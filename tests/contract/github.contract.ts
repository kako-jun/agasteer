/**
 * 実 GitHub の契約テスト（#376 / 設計書 §4.3）。T71・T76・T77。
 * `npm run test:contract` だけが走らせる（通常の `npm test` と CI には入らない）。
 *
 * アプリは常に既定ブランチへ書くので、実行ごとに使い捨てブランチ（contract-<日時>-<乱数>）を
 * 既定ブランチから作り、branchOverride（src/lib/api/github/sync-target.ts）でそこへ向ける。
 * 終わりに finally でブランチを消す。トークンの値はどこにも出さない。
 *
 * GitLab 側は PR 13 で有効化する（今は it.todo）。
 */
import 'fake-indexeddb/auto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Leaf, Note, Metadata, Settings } from '../../src/lib/types'
import { requireGithubEnv } from './env'
import {
  createBranchFromDefault,
  deleteBranch,
  getBranchHead,
  getDefaultBranch,
  makeBranchName,
  sweepStaleContractBranches,
} from './github-api'

// github.ts は stores 経由で localStorage に触れるので、動的 import の前にスタブする
// （tests/e2e/github-sync.e2e.test.ts と同じ理由）。
let storage = new Map<string, string>()
;(globalThis as any).localStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, v),
  removeItem: (k: string) => void storage.delete(k),
  clear: () => storage.clear(),
  key: (i: number) => Array.from(storage.keys())[i] ?? null,
  get length() {
    return storage.size
  },
}
/** 別端末の再現: 端末ローカルの保存値を空にする */
function switchToFreshDevice(): void {
  storage = new Map()
}

const { pushAllWithTreeAPI, pullFromGitHub, fetchRemoteHeadSha } =
  await import('../../src/lib/api/github')
const { setBranchOverrideForTest, getSyncBranch } =
  await import('../../src/lib/api/github/sync-target')

const TIMEOUT = 120_000
const STALE_READS = 20

function makeSettings(token: string, repoName: string): Settings {
  return { token, repoName, theme: 'yomi', toolName: 'Agasteer', locale: 'ja' }
}

function baseState(tag: string): { leaves: Leaf[]; notes: Note[]; metadata: Metadata } {
  const note: Note = { id: 'c-note-1', name: 'Contract', order: 0 }
  const sub: Note = { id: 'c-note-2', name: 'sub 🦀', parentId: note.id, order: 0 }
  const leaves: Leaf[] = [
    {
      id: 'c-leaf-1',
      title: 'memo',
      noteId: note.id,
      content: `# memo\n\n${tag}\n日本語と絵文字 🍵\n`,
      updatedAt: 1_700_000_000_001,
      order: 0,
    },
    {
      id: 'c-leaf-2',
      title: 'inner',
      noteId: sub.id,
      content: `inner ${tag}\n`,
      updatedAt: 1_700_000_000_002,
      order: 0,
    },
  ]
  return {
    leaves,
    notes: [note, sub],
    metadata: { version: 1, notes: {}, leaves: {}, pushCount: 0 },
  }
}

function contentByTitle(leaves: Leaf[]): Map<string, string> {
  return new Map(leaves.map((l) => [l.title, l.content]))
}

describe.each(['github', 'gitlab'] as const)('契約テスト: %s', (host) => {
  if (host === 'gitlab') {
    // PR 13 で有効化（AGASTEER_CONTRACT_GITLAB_TOKEN / _PROJECT を必須にする）
    it.todo('T71 Pull → 編集 → Push → 別端末で Pull（往復一致）')
    it.todo(
      'T76 失効トークン・存在しないプロジェクト → エラーの種類／403 insufficient_granular_scope を検出して固定文言（権限名は取り出さない）'
    )
    it.todo('T77 書いた直後の HEAD を N 回読み、古い値の頻度を記録（失敗にしない）')
    return
  }

  const { token, repo } = requireGithubEnv()
  const settings = makeSettings(token, repo)
  const branch = makeBranchName()

  let defaultBranch = ''
  let defaultHeadBefore: string | null = null

  /** 既定ブランチへ書いていないこと（先頭 SHA が実行前と同じ） */
  async function expectDefaultBranchUntouched(): Promise<void> {
    const now = await getBranchHead(token, repo, defaultBranch)
    expect(
      now,
      `既定ブランチ ${defaultBranch} の先頭が実行中に変わりました。契約テストが既定ブランチへ書いた可能性があります`
    ).toBe(defaultHeadBefore)
  }

  beforeAll(async () => {
    // 中断で残った古い contract-* ブランチを掃除（contract- で始まるものだけ。既定ブランチは消さない）
    await sweepStaleContractBranches(token, repo)
    defaultBranch = await getDefaultBranch(token, repo)
    expect(branch, '使い捨てブランチ名が既定ブランチと同じです').not.toBe(defaultBranch)
    defaultHeadBefore = await getBranchHead(token, repo, defaultBranch)
    await createBranchFromDefault(token, repo, branch)
    setBranchOverrideForTest(branch)

    // 最初の書き込みの前に、上書きが効いていることを確かめる（効かなければここで失敗）
    expect(getSyncBranch(defaultBranch), '同期先ブランチの上書きが効いていません').toBe(branch)
    // 読み取りの経路も使い捨てブランチを向いていること。存在しないブランチへ向けると
    // ref が無い（empty_repository）はずで、既定ブランチを読んでいれば success になる
    setBranchOverrideForTest(`${branch}-probe-none`)
    const probe = await fetchRemoteHeadSha(settings)
    setBranchOverrideForTest(branch)
    expect(probe.status, '読み取りが同期先の上書きに従っていません').toBe('empty_repository')
    const head = await fetchRemoteHeadSha(settings)
    expect(head.status).toBe('success')
    expect(head.status === 'success' ? head.commitSha : null).toBe(
      await getBranchHead(token, repo, branch)
    )
    const readPull = await pullFromGitHub(settings)
    expect(readPull.success, `書き込み前の Pull: ${readPull.message}`).toBe(true)
  }, TIMEOUT)

  afterAll(async () => {
    setBranchOverrideForTest(null)
    try {
      // 失敗してもブランチ削除は必ず行う
      await expectDefaultBranchUntouched()
    } finally {
      await deleteBranch(token, repo, branch)
    }
  }, TIMEOUT)

  it(
    'T71 Pull → 編集 → Push → 別端末で Pull（往復一致）',
    async () => {
      const tag = `T71-${Date.now()}`
      const { leaves, notes, metadata } = baseState(tag)

      // 初期状態を Push
      const first = await pushAllWithTreeAPI({ leaves, notes, settings, localMetadata: metadata })
      expect(first.success, `初回 Push: ${first.message} ${first.errorCode ?? ''}`).toBe(true)

      // 端末 A: Pull
      const pullA = await pullFromGitHub(settings)
      expect(pullA.success, `Pull A: ${pullA.message} ${pullA.errorCode ?? ''}`).toBe(true)
      expect(contentByTitle(pullA.leaves)).toEqual(contentByTitle(leaves))

      // 編集 → Push
      const edited = pullA.leaves.map((l) =>
        l.title === 'memo' ? { ...l, content: `${l.content}\n編集 ${tag} ✏️\n` } : l
      )
      const pushed = await pushAllWithTreeAPI({
        leaves: edited,
        notes: pullA.notes,
        settings,
        localMetadata: pullA.metadata,
      })
      expect(pushed.success, `編集 Push: ${pushed.message} ${pushed.errorCode ?? ''}`).toBe(true)
      expect(pushed.changedLeafCount).toBe(1)

      // 別端末で Pull（端末ローカルの保存値なし）
      switchToFreshDevice()
      const pullB = await pullFromGitHub(settings)
      expect(pullB.success, `Pull B: ${pullB.message} ${pullB.errorCode ?? ''}`).toBe(true)
      expect(contentByTitle(pullB.leaves)).toEqual(contentByTitle(edited))
      expect(pullB.notes.map((n) => n.name).sort()).toEqual(pullA.notes.map((n) => n.name).sort())
      // 同じ内容を再 Push しても変更なし（冪等）
      const again = await pushAllWithTreeAPI({
        leaves: pullB.leaves,
        notes: pullB.notes,
        settings,
        localMetadata: pullB.metadata,
      })
      expect(again.success).toBe(true)
      expect(again.message).toBe('github.noChanges')

      await expectDefaultBranchUntouched()
    },
    TIMEOUT
  )

  it(
    'T76 失効（無効）トークン → 401、存在しないリポ → 404（Pull と Push）',
    async () => {
      const { leaves, notes, metadata } = baseState('T76')

      // 無効なトークン（形だけ。実在しない値）
      const bad = makeSettings('github_pat_contract_test_invalid_token', repo)
      const pull401 = await pullFromGitHub(bad)
      expect(pull401.success).toBe(false)
      expect(pull401.httpStatus).toBe(401)
      expect(pull401.errorCode).toBe('E-2003')
      const push401 = await pushAllWithTreeAPI({
        leaves,
        notes,
        settings: bad,
        localMetadata: metadata,
      })
      expect(push401.success).toBe(false)
      expect(push401.httpStatus).toBe(401)

      // 存在しないリポ（有効なトークン）
      const owner = repo.split('/')[0]
      const ghost = makeSettings(token, `${owner}/agasteer-contract-no-such-repo-${Date.now()}`)
      const pull404 = await pullFromGitHub(ghost)
      expect(pull404.success).toBe(false)
      expect(pull404.httpStatus).toBe(404)
      const push404 = await pushAllWithTreeAPI({
        leaves,
        notes,
        settings: ghost,
        localMetadata: metadata,
      })
      expect(push404.success).toBe(false)
      expect(push404.httpStatus).toBe(404)
    },
    TIMEOUT
  )

  it(
    'T77 書いた直後の HEAD を N 回読み、古い値の頻度を記録する（失敗にしない）',
    async () => {
      const { leaves, notes, metadata } = baseState(`T77-${Date.now()}`)
      const pushed = await pushAllWithTreeAPI({ leaves, notes, settings, localMetadata: metadata })
      expect(pushed.success, `Push: ${pushed.message} ${pushed.errorCode ?? ''}`).toBe(true)
      const written = pushed.commitSha
      expect(written, 'Push の結果にコミット SHA が無い').toBeTruthy()

      let stale = 0
      let firstStaleAt: number | null = null
      for (let i = 0; i < STALE_READS; i++) {
        const head = await getBranchHead(token, repo, branch)
        if (head !== written) {
          stale++
          if (firstStaleAt === null) firstStaleAt = i + 1
        }
      }
      // 観測だけ。失敗にしない（#316 の手がかり）。PR 本文に貼る
      console.log(
        `[T77] github: 書いた直後の HEAD を ${STALE_READS} 回読んで古い値 ${stale} 回` +
          (firstStaleAt === null ? '' : `（初回は ${firstStaleAt} 回目）`)
      )
      // 観測のみ。失敗にしない
    },
    TIMEOUT
  )
})
