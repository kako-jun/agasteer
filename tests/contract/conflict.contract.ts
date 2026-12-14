/**
 * 実機の契約テスト: 競合と同時 Push（#385 / 設計書 §4.3）。T72・T79。
 *
 * 2 端末を 1 プロセスで再現する（端末ごとの手元は、Pull の結果を持つ変数。端末ローカルの保存値は
 * `switchToFreshDevice` で空にする）。競合の流れは、アプリが stale のときに通るのと同じ部品を順に呼ぶ:
 * stale の判定（`checkStaleStatus`）→ 共通の基準とリモートのスナップショット（`fetchCommitSnapshot`）→
 * 3 方向マージ（`mergeWorld`）→ マージ結果の Push。ストア・ダイアログ（`actions/conflict-*`）は通さない
 * （画面の層は偽リモートの通しシナリオが固定している。ここで確かめるのは、実機の応答で同じ結果になること）。
 *
 * #385: 下書き。書いたが実機では未実行（トークンが来てから流して直す）。
 */
import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import type { Leaf, Note, Settings } from '../../src/lib/types'
import {
  TIMEOUT,
  baseState,
  contentByTitle,
  editLeaf,
  loadApp,
  observe,
  switchToFreshDevice,
  useIsolatedBranch,
  why,
  type LocalState,
} from './harness'
import { HOST_NAMES, createHost } from './hosts'

const app = await loadApp()

/** 端末の手元（Pull の結果） */
interface DeviceView extends LocalState {
  commitSha: string
}

async function pushState(settings: Settings, s: LocalState) {
  return app.pushAllWithTreeAPI({
    leaves: s.leaves,
    notes: s.notes,
    settings,
    localMetadata: s.metadata,
  })
}

/** 別端末として Pull する */
async function pullAsDevice(settings: Settings, label: string): Promise<DeviceView> {
  switchToFreshDevice()
  const r = await app.pullFromGitHub(settings)
  expect(r.success, `Pull ${label}: ${why(r)}`).toBe(true)
  expect(r.commitSha, `Pull ${label} にコミット SHA が無い`).toBeTruthy()
  return { leaves: r.leaves, notes: r.notes, metadata: r.metadata, commitSha: r.commitSha! }
}

/**
 * stale を検出し、基準とリモートのスナップショットを読んで 3 方向マージする（アプリの比較と同じ部品）
 */
async function compareWithRemote(
  settings: Settings,
  baseSha: string,
  local: { leaves: Leaf[]; notes: Note[] }
) {
  const stale = await app.checkStaleStatus(settings, baseSha)
  expect(stale.status, 'リモートが進んだのに stale にならない').toBe('stale')
  const remoteSha = stale.status === 'stale' ? stale.remoteCommitSha : ''
  const cache = new Map<string, string>()
  const base = await app.fetchCommitSnapshot(settings, baseSha, {
    includeArchive: false,
    contentCache: cache,
  })
  const remote = await app.fetchCommitSnapshot(settings, remoteSha, {
    includeArchive: false,
    contentCache: cache,
  })
  if (base.status !== 'success') throw new Error(`基準のスナップショット: ${base.reason}`)
  if (remote.status !== 'success') throw new Error(`リモートのスナップショット: ${remote.reason}`)
  expect(base.hasUntrackedEntries || remote.hasUntrackedEntries).toBe(false)
  const merge = app.mergeWorld(base.home, local, remote.home)
  return { merge, remoteSha, remoteMetadata: remote.home.metadata }
}

describe.each(HOST_NAMES)('契約テスト（競合）: %s', (name) => {
  const host = createHost(name)
  const iso = useIsolatedBranch(host, () => app)
  const settings = host.settings()

  /** 基準を Push し、端末 A・B が同じ基準を Pull した状態を作る */
  async function twoDevicesOnSameBase(tag: string) {
    const first = await pushState(settings, baseState(tag))
    expect(first.success, `基準の Push: ${why(first)}`).toBe(true)
    const a = await pullAsDevice(settings, 'A')
    const b = await pullAsDevice(settings, 'B')
    expect(b.commitSha).toBe(a.commitSha)
    return { a, b }
  }

  it(
    'T72-1 競合: 別ファイルの編集 → 自動でマージでき、両方の編集が残る',
    async () => {
      const tag = `T72-1-${Date.now()}`
      const { a, b } = await twoDevicesOnSameBase(tag)
      const aPushed = await pushState(settings, {
        ...a,
        leaves: editLeaf(a.leaves, 'inner', (c) => `${c}A の編集\n`),
      })
      expect(aPushed.success, `A の Push: ${why(aPushed)}`).toBe(true)

      const local = { notes: b.notes, leaves: editLeaf(b.leaves, 'memo', (c) => `${c}B の編集\n`) }
      const { merge, remoteSha, remoteMetadata } = await compareWithRemote(
        settings,
        b.commitSha,
        local
      )
      expect(merge.conflicts).toEqual([])
      expect(merge.merged).not.toBeNull()
      expect(remoteSha).toBe(aPushed.commitSha)

      const pushed = await pushState(settings, { ...merge.merged!, metadata: remoteMetadata })
      expect(pushed.success, `マージ結果の Push: ${why(pushed)}`).toBe(true)
      const after = await pullAsDevice(settings, '確認')
      const content = contentByTitle(after.leaves)
      expect(content.get('inner')).toContain('A の編集')
      expect(content.get('memo')).toContain('B の編集')
      await iso.expectDefaultBranchUntouched()
    },
    TIMEOUT
  )

  it(
    'T72-2 競合: 同じ行を別の内容に → 行の競合として検出し、自動ではマージしない',
    async () => {
      const tag = `T72-2-${Date.now()}`
      const { a, b } = await twoDevicesOnSameBase(tag)
      const aPushed = await pushState(settings, {
        ...a,
        leaves: editLeaf(a.leaves, 'memo', (c) => c.replace(tag, `${tag} A`)),
      })
      expect(aPushed.success, `A の Push: ${why(aPushed)}`).toBe(true)

      const local = {
        notes: b.notes,
        leaves: editLeaf(b.leaves, 'memo', (c) => c.replace(tag, `${tag} B`)),
      }
      const { merge } = await compareWithRemote(settings, b.commitSha, local)
      expect(merge.merged).toBeNull()
      expect(merge.conflicts.map((c) => ({ kind: c.kind, target: c.target }))).toEqual([
        { kind: 'content', target: 'leaf' },
      ])
      // リモート（先着の A）は書き換わっていない
      const after = await pullAsDevice(settings, '確認')
      expect(contentByTitle(after.leaves).get('memo')).toContain(`${tag} A`)
    },
    TIMEOUT
  )

  it(
    'T72-3 競合: 削除×編集 → 削除と編集の競合として検出する',
    async () => {
      const tag = `T72-3-${Date.now()}`
      const { a, b } = await twoDevicesOnSameBase(tag)
      const aPushed = await pushState(settings, {
        ...a,
        leaves: a.leaves.filter((l) => l.title !== 'inner'),
      })
      expect(aPushed.success, `A の Push（削除）: ${why(aPushed)}`).toBe(true)

      const local = { notes: b.notes, leaves: editLeaf(b.leaves, 'inner', (c) => `${c}B\n`) }
      const { merge } = await compareWithRemote(settings, b.commitSha, local)
      expect(merge.merged).toBeNull()
      expect(merge.conflicts.map((c) => ({ kind: c.kind, deletedBy: c.deletedBy }))).toEqual([
        { kind: 'deleteEdit', deletedBy: 'remote' },
      ])
    },
    TIMEOUT
  )

  it(
    'T79 2 端末から同時に Push → 片方は競合として取得し直し、先着の編集が残り、ファイル集合が両方で一致',
    async () => {
      const tag = `T79-${Date.now()}`
      const { a, b } = await twoDevicesOnSameBase(tag)
      const localA = { ...a, leaves: editLeaf(a.leaves, 'memo', (c) => `${c}A ${tag}\n`) }
      const localB = { ...b, leaves: editLeaf(b.leaves, 'inner', (c) => `${c}B ${tag}\n`) }

      // アプリの Push と同じく、送る直前に stale を判定してから送る（判定から送信までが本物の窓）
      const attempt = async (local: DeviceView) => {
        const stale = await app.checkStaleStatus(settings, local.commitSha)
        if (stale.status !== 'up_to_date') return { kind: 'stale-before-push' as const }
        const r = await pushState(settings, local)
        const kind = r.raced ? 'raced' : r.success ? 'landed' : 'failed'
        return { kind, r } as const
      }
      const [ra, rb] = await Promise.all([attempt(localA), attempt(localB)])
      const detail = (x: Awaited<ReturnType<typeof attempt>>) =>
        'r' in x ? `${x.kind}（${why(x.r)}）` : x.kind
      observe('T79', name, `同時 Push の結果 A=${detail(ra)}・B=${detail(rb)}`)
      expect(
        [ra, rb].filter((x) => x.kind === 'landed').length,
        '同時 Push で 1 本も着地しない'
      ).toBeGreaterThanOrEqual(1)
      for (const x of [ra, rb]) {
        if (x.kind === 'failed') throw new Error(`同時 Push が競合以外で失敗: ${detail(x)}`)
      }

      if (ra.kind === 'landed' && rb.kind === 'landed') {
        // 同時にならなかった（後着の Push が、先着が着地したあとの先端を読んで積んだ）。
        // 本物の窓（判定から送信まで）の外なので、競合の流れは確かめられない。記録して終える
        observe('T79', name, '同時にならなかった（後着が先着の上に積んだ）。もう一度流して確かめる')
        return
      }

      // 負けた端末: 取得し直して比較 → 自動マージ（別ファイルなので競合なし）→ 再 Push
      const loser = ra.kind === 'landed' ? localB : localA
      const { merge, remoteMetadata } = await compareWithRemote(settings, loser.commitSha, loser)
      expect(merge.conflicts).toEqual([])
      const retried = await pushState(settings, { ...merge.merged!, metadata: remoteMetadata })
      expect(retried.success, `負けた端末の再 Push: ${why(retried)}`).toBe(true)

      // 両端末で Pull して、ファイル集合（タイトルと本文）が一致し、先着の編集も残っている
      const viewA = await pullAsDevice(settings, 'A（確認）')
      const viewB = await pullAsDevice(settings, 'B（確認）')
      expect(contentByTitle(viewA.leaves)).toEqual(contentByTitle(viewB.leaves))
      expect(contentByTitle(viewA.leaves).get('memo')).toContain(`A ${tag}`)
      expect(contentByTitle(viewA.leaves).get('inner')).toContain(`B ${tag}`)
      await iso.expectDefaultBranchUntouched()
    },
    TIMEOUT
  )
})
