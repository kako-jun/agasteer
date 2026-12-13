/**
 * 実機の契約テスト: 同期の往復とエラーの種類（#376・#385 / 設計書 §4.3）。T71・T76・T77・T78。
 * `npm run test:contract` だけが走らせる（通常の `npm test` と CI には入らない）。
 *
 * GitHub と GitLab に同じシナリオを流す（`describe.each`）。アプリは常に既定ブランチへ書くので、実行ごとに
 * 使い捨てブランチ（contract-<日時>-<乱数>）を既定ブランチから作り、同期先ブランチの上書きでそこへ向ける
 * （`harness.ts` の `useIsolatedBranch`。GitLab は保護してから流す）。トークンの値はどこにも出さない。
 *
 * #385: GitLab 側は下書き。書いたが実機では未実行（トークンが来てから流して直す）。
 */
import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { OPTIONAL_ENV, readEnv } from './env'
import {
  TIMEOUT,
  baseState,
  contentByTitle,
  countMatching,
  countRequests,
  editLeaf,
  loadApp,
  observe,
  switchToFreshDevice,
  useIsolatedBranch,
  why,
} from './harness'
import { HOST_NAMES, createHost, type ExpectedFailure } from './hosts'

const app = await loadApp()
const STALE_READS = 20

function expectFailure(
  r: { success: boolean; message: string; errorCode?: string; httpStatus?: number },
  expected: ExpectedFailure,
  label: string
): void {
  expect(r.success, `${label}: 失敗するはず`).toBe(false)
  expect({ httpStatus: r.httpStatus, errorCode: r.errorCode, message: r.message }, label).toEqual(
    expected
  )
}

describe.each(HOST_NAMES)('契約テスト（同期）: %s', (name) => {
  const host = createHost(name)
  const iso = useIsolatedBranch(host, () => app)
  const settings = host.settings()

  it(
    'T71 Pull → 編集 → Push → 別端末で Pull（往復一致）',
    async () => {
      const tag = `T71-${Date.now()}`
      const { leaves, notes, metadata } = baseState(tag)

      // 初期状態を Push
      const first = await app.pushAllWithTreeAPI({
        leaves,
        notes,
        settings,
        localMetadata: metadata,
      })
      expect(first.success, `初回 Push: ${why(first)}`).toBe(true)

      // 端末 A: Pull
      const pullA = await app.pullFromGitHub(settings)
      expect(pullA.success, `Pull A: ${why(pullA)}`).toBe(true)
      expect(contentByTitle(pullA.leaves)).toEqual(contentByTitle(leaves))

      // 編集 → Push（GitLab は metadata.json の照合値 `last_commit_id` を読む回数を観測する。C22）
      const edited = editLeaf(pullA.leaves, 'memo', (c) => `${c}\n編集 ${tag} ✏️\n`)
      const { result: pushed, requests } = await countRequests(() =>
        app.pushAllWithTreeAPI({
          leaves: edited,
          notes: pullA.notes,
          settings,
          localMetadata: pullA.metadata,
        })
      )
      expect(pushed.success, `編集 Push: ${why(pushed)}`).toBe(true)
      expect(pushed.changedLeafCount).toBe(1)
      observe(
        'T71',
        name,
        `編集の Push の通信 ${requests.length} 回` +
          (name === 'gitlab'
            ? `（metadata.json の照合値の読み取り ${countMatching(requests, /\/repository\/files\/\.agasteer%2Fnotes%2Fmetadata\.json$/)} 回。C22）`
            : '')
      )

      // 別端末で Pull（端末ローカルの保存値なし）
      switchToFreshDevice()
      const pullB = await app.pullFromGitHub(settings)
      expect(pullB.success, `Pull B: ${why(pullB)}`).toBe(true)
      expect(contentByTitle(pullB.leaves)).toEqual(contentByTitle(edited))
      expect(pullB.notes.map((n) => n.name).sort()).toEqual(pullA.notes.map((n) => n.name).sort())
      // 同じ内容を再 Push しても変更なし（冪等）
      const again = await app.pushAllWithTreeAPI({
        leaves: pullB.leaves,
        notes: pullB.notes,
        settings,
        localMetadata: pullB.metadata,
      })
      expect(again.success, `再 Push: ${why(again)}`).toBe(true)
      expect(again.message).toBe('github.noChanges')

      await iso.expectDefaultBranchUntouched()
    },
    TIMEOUT
  )

  it(
    'T76 失効（無効）トークン → 401、存在しないリポ → 404（Pull と Push）',
    async () => {
      const { leaves, notes, metadata } = baseState('T76')

      // 無効なトークン（形だけ。実在しない値）
      const bad = host.settings(host.invalidToken)
      expectFailure(await app.pullFromGitHub(bad), host.expected.pull401, 'Pull（無効なトークン）')
      expectFailure(
        await app.pushAllWithTreeAPI({ leaves, notes, settings: bad, localMetadata: metadata }),
        host.expected.push401,
        'Push（無効なトークン）'
      )

      // 存在しないリポ（有効なトークン）
      const ghost = host.ghostSettings()
      expectFailure(
        await app.pullFromGitHub(ghost),
        host.expected.pull404,
        'Pull（存在しないリポ）'
      )
      expectFailure(
        await app.pushAllWithTreeAPI({ leaves, notes, settings: ghost, localMetadata: metadata }),
        host.expected.push404,
        'Push（存在しないリポ）'
      )
    },
    TIMEOUT
  )

  if (name === 'gitlab') {
    const narrow = readEnv(OPTIONAL_ENV.gitlabNarrowToken)
    if (!narrow) {
      it.todo(
        `T76 権限不足の 403 insufficient_granular_scope → 固定文言（未実行: ${OPTIONAL_ENV.gitlabNarrowToken} が無い）`
      )
    } else {
      it(
        'T76 権限不足の 403 insufficient_granular_scope → 固定文言（権限名は取り出さない）',
        async () => {
          const { leaves, notes, metadata } = baseState('T76-scope')
          const s = host.settings(narrow)
          const pull = await app.pullFromGitHub(s)
          expect(pull.success).toBe(false)
          expect(pull.httpStatus).toBe(403)
          expect(pull.message).toBe('settings.gitlab.scopeMissing')
          const push = await app.pushAllWithTreeAPI({
            leaves,
            notes,
            settings: s,
            localMetadata: metadata,
          })
          expect(push.success).toBe(false)
          expect(push.httpStatus).toBe(403)
          expect(push.message).toBe('settings.gitlab.scopeMissing')
          observe('T76', name, `権限不足の 403: Pull ${pull.errorCode}・Push ${push.errorCode}`)
        },
        TIMEOUT
      )
    }
  }

  it(
    'T77 書いた直後の HEAD を N 回読み、古い値の頻度を記録する（失敗にしない）',
    async () => {
      const { leaves, notes, metadata } = baseState(`T77-${Date.now()}`)
      const pushed = await app.pushAllWithTreeAPI({
        leaves,
        notes,
        settings,
        localMetadata: metadata,
      })
      expect(pushed.success, `Push: ${why(pushed)}`).toBe(true)
      const written = pushed.commitSha
      expect(written, 'Push の結果にコミット SHA が無い').toBeTruthy()

      let stale = 0
      let firstStaleAt: number | null = null
      for (let i = 0; i < STALE_READS; i++) {
        const head = await host.getBranchHead(iso.branch)
        if (head !== written) {
          stale++
          if (firstStaleAt === null) firstStaleAt = i + 1
        }
      }
      // 観測だけ。失敗にしない（#316 の手がかり）。PR 本文に貼る
      observe(
        'T77',
        name,
        `書いた直後の HEAD を ${STALE_READS} 回読んで古い値 ${stale} 回` +
          (firstStaleAt === null ? '' : `（初回は ${firstStaleAt} 回目）`)
      )
    },
    TIMEOUT
  )

  it(
    'T78 全ファイル削除 → Pull が「空の成功」になり、そのあと Push できる',
    async () => {
      const { leaves, notes, metadata } = baseState(`T78-${Date.now()}`)
      const first = await app.pushAllWithTreeAPI({
        leaves,
        notes,
        settings,
        localMetadata: metadata,
      })
      expect(first.success, `初回 Push: ${why(first)}`).toBe(true)

      // アプリの外で全ファイルを消す（GitLab の Web の編集・他のツールの再現）
      const emptied = await host.deleteAllFiles(iso.branch)

      switchToFreshDevice()
      const pull = await app.pullFromGitHub(settings)
      expect(pull.success, `空の Pull: ${why(pull)}`).toBe(true)
      expect(pull.leaves).toEqual([])
      expect(pull.notes).toEqual([])
      expect(pull.commitSha).toBe(emptied)

      // 空の状態から元に戻す Push が通る
      const restored = await app.pushAllWithTreeAPI({
        leaves,
        notes,
        settings,
        localMetadata: pull.metadata,
      })
      expect(restored.success, `空からの Push: ${why(restored)}`).toBe(true)
      const after = await app.pullFromGitHub(settings)
      expect(contentByTitle(after.leaves)).toEqual(contentByTitle(leaves))

      await iso.expectDefaultBranchUntouched()
    },
    TIMEOUT
  )
})
