/**
 * 実機の契約テスト: アーカイブと、本文の多い初回 Pull（#385 / 設計書 §4.3）。T73・T80。
 *
 * T80 の GitLab は、取る本文が `GITLAB_ARCHIVE_THRESHOLD`（30 件）を超えるとまとめ取り（archive.zip）を通る（§4.10）。
 * まとめ取りを通ったか・429 が出たか・かかった時間は、通信を数えて記録するだけで、失敗にしない
 * （30 件・60 秒は PR 13 の実測で見直す値。§4.3 の T77 と同じ扱い。値は変えない）。
 *
 * #385: 下書き。書いたが実機では未実行（トークンが来てから流して直す）。
 */
import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import type { Leaf, Note } from '../../src/lib/types'
import {
  TIMEOUT,
  baseState,
  contentByTitle,
  countMatching,
  countRequests,
  emptyMetadata,
  loadApp,
  observe,
  switchToFreshDevice,
  useIsolatedBranch,
  why,
} from './harness'
import { HOST_NAMES, createHost } from './hosts'

const app = await loadApp()
// アプリのモジュールは localStorage を置いたあと（harness の読み込みのあと）に読む
const { GITLAB_ARCHIVE_THRESHOLD } = await import('../../src/lib/api/remote/gitlab-bulk')
const { GITLAB_RATE_LIMIT_WAIT_SECONDS } = await import('../../src/lib/api/remote/gitlab-http')

/** T80 のリーフの数（まとめ取りのしきい値より多く） */
const MANY_LEAVES = GITLAB_ARCHIVE_THRESHOLD + 5

describe.each(HOST_NAMES)('契約テスト（アーカイブ）: %s', (name) => {
  const host = createHost(name)
  const iso = useIsolatedBranch(host, () => app)
  const settings = host.settings()

  it(
    'T73 アーカイブへ移動 → 別端末で Pull → アーカイブを開く',
    async () => {
      const tag = `T73-${Date.now()}`
      const home = baseState(tag)
      const first = await app.pushAllWithTreeAPI({
        leaves: home.leaves,
        notes: home.notes,
        settings,
        localMetadata: home.metadata,
      })
      expect(first.success, `初回 Push: ${why(first)}`).toBe(true)

      // memo をアーカイブへ移す（Home から外し、アーカイブのノートの下に置く）
      const moved = home.leaves.find((l) => l.title === 'memo')!
      const archiveNote: Note = { id: 'c-archive-note-1', name: 'Archived', order: 0 }
      const archiveLeaves: Leaf[] = [{ ...moved, noteId: archiveNote.id }]
      const pushed = await app.pushAllWithTreeAPI({
        leaves: home.leaves.filter((l) => l.id !== moved.id),
        notes: home.notes,
        settings,
        localMetadata: home.metadata,
        archiveLeaves,
        archiveNotes: [archiveNote],
        archiveMetadata: emptyMetadata(),
        isArchiveLoaded: true,
      })
      expect(pushed.success, `アーカイブ移動の Push: ${why(pushed)}`).toBe(true)

      // 別端末: Home を Pull（アーカイブは遅延ロード）→ アーカイブを開く（Home と同じコミットで読む）
      switchToFreshDevice()
      const pull = await app.pullFromGitHub(settings)
      expect(pull.success, `Pull: ${why(pull)}`).toBe(true)
      expect(contentByTitle(pull.leaves).has('memo')).toBe(false)
      const archive = await app.pullArchive(settings, { commitSha: pull.commitSha })
      expect(archive.success, `アーカイブの Pull: ${why(archive)}`).toBe(true)
      expect(archive.notes.map((n) => n.name)).toEqual(['Archived'])
      expect(contentByTitle(archive.leaves)).toEqual(new Map([['memo', moved.content]]))

      await iso.expectDefaultBranchUntouched()
    },
    TIMEOUT
  )

  it(
    `T80 ${MANY_LEAVES} 件の本文がある状態で初回 Pull（GitLab はまとめ取りの経路）`,
    async () => {
      const tag = `T80-${Date.now()}`
      const note: Note = { id: 'c-many-note', name: 'Many', order: 0 }
      const leaves: Leaf[] = Array.from({ length: MANY_LEAVES }, (_, i) => ({
        id: `c-many-${i}`,
        title: `leaf-${String(i).padStart(2, '0')}`,
        noteId: note.id,
        content: `${tag} ${i}\n本文 ${i} 🍙\n`,
        updatedAt: 1_700_000_000_000 + i,
        order: i,
      }))
      const pushed = await app.pushAllWithTreeAPI({
        leaves,
        notes: [note],
        settings,
        localMetadata: emptyMetadata(),
      })
      expect(pushed.success, `Push: ${why(pushed)}`).toBe(true)

      switchToFreshDevice()
      const startedAt = Date.now()
      const { result: pull, requests } = await countRequests(() => app.pullFromGitHub(settings))
      const elapsed = Date.now() - startedAt
      expect(pull.success, `初回 Pull: ${why(pull)}`).toBe(true)
      expect(contentByTitle(pull.leaves)).toEqual(contentByTitle(leaves))

      // 記録だけ（30 件・60 秒は PR 13 の実測で見直す）
      const zip = countMatching(requests, /\/repository\/archive\.zip$/)
      const raw = countMatching(requests, /\/(repository\/blobs\/[^/]+\/raw|git\/blobs\/[^/]+)$/)
      const limited = requests.filter((r) => r.status === 429).length
      observe(
        'T80',
        name,
        `初回 Pull ${elapsed}ms・通信 ${requests.length} 回（まとめ取り ${zip} 回・1 件ずつの本文 ${raw} 回・429 ${limited} 回）。` +
          `今の値: まとめ取りのしきい値 ${GITLAB_ARCHIVE_THRESHOLD} 件・429 の待ち ${GITLAB_RATE_LIMIT_WAIT_SECONDS} 秒`
      )

      await iso.expectDefaultBranchUntouched()
    },
    TIMEOUT
  )
})
