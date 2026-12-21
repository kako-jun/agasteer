/**
 * Characterization テスト（#231 Wave A）— pushAllWithTreeAPI
 *
 * 対象: pushAllWithTreeAPI（blob/tree/commit/ref の GitHub Git Data API シーケンス）
 *
 * 本番コードは変更しない。現状の API 呼び出し列・リクエストボディ・差分判定・
 * 各エラー分岐を fetch モックで観測して golden master に固定する。
 *
 * シーケンス（既存リポ・変更ありの golden path）:
 *   1. GET  /repos/{repo}                      -> default_branch
 *   2. GET  /git/ref/heads/{branch}            -> object.sha (HEAD commit)
 *   3. GET  /git/commits/{sha}                 -> tree.sha (base tree)
 *   4. GET  /git/trees/{baseTreeSha}?recursive=1 -> 既存ファイル一覧
 *   5. (既存 metadata.json があれば) GET /git/blobs/{sha} -> pushCount
 *   6. POST /git/trees                         -> 新 tree sha
 *   7. POST /git/commits                       -> 新 commit sha
 *   8. PATCH /git/refs/heads/{branch}          -> ref 更新
 */

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'

import {
  createFetchMock,
  makeSettings,
  makeNote,
  makeLeaf,
  b64,
  type FetchMock,
} from './fetch-mock'

// localStorage スタブ → 動的 import（github-status 側と同じ理由）
const storageBacking = new Map<string, string>()
;(globalThis as any).localStorage = {
  getItem: (k: string) => storageBacking.get(k) ?? null,
  setItem: (k: string, v: string) => void storageBacking.set(k, v),
  removeItem: (k: string) => void storageBacking.delete(k),
  clear: () => storageBacking.clear(),
  key: (i: number) => Array.from(storageBacking.keys())[i] ?? null,
  get length() {
    return storageBacking.size
  },
}

// #326: 診断ログは IndexedDB に書かず、呼び出しだけを観測する
const recordDiagMock = vi.hoisted(() => vi.fn())
vi.mock('../../../diagnostics/record', () => ({ recordDiag: recordDiagMock }))

const { pushAllWithTreeAPI } = await import('../../github')
const { calculateGitBlobSha } = await import('../sha')
const { PUSH_TIMEOUT_MS } = await import('../../../sync/constants')

let mock: FetchMock

beforeEach(() => {
  mock = createFetchMock()
  vi.stubGlobal('fetch', mock.fn)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  recordDiagMock.mockClear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const REPO = 'https://api.github.com/repos/owner/repo'

/** 既存リポの 1〜4 段（repo/ref/commit/tree）を仕込む共通ヘルパ */
function stageExistingRepo(opts: {
  branch?: string
  headSha?: string
  baseTreeSha?: string
  treeEntries?: Array<{ path: string; mode?: string; type?: string; sha: string }>
  truncated?: boolean
}) {
  const branch = opts.branch ?? 'main'
  const headSha = opts.headSha ?? 'head-commit-sha'
  const baseTreeSha = opts.baseTreeSha ?? 'base-tree-sha'
  mock
    .on('GET', REPO, { json: { default_branch: branch } })
    .on('GET', `/git/ref/heads/${branch}`, { json: { object: { sha: headSha } } })
    .on('GET', `/git/commits/${headSha}`, { json: { tree: { sha: baseTreeSha } } })
    .on('GET', `/git/trees/${baseTreeSha}?recursive=1`, {
      json: {
        truncated: opts.truncated ?? false,
        tree: (opts.treeEntries ?? []).map((e) => ({
          path: e.path,
          mode: e.mode ?? '100644',
          type: e.type ?? 'blob',
          sha: e.sha,
        })),
      },
    })
  return { branch, headSha, baseTreeSha }
}

/** 6〜8 段（new tree / new commit / patch ref）を仕込む共通ヘルパ */
function stageWriteSequence(opts: { branch?: string; newTreeSha?: string; newCommitSha?: string }) {
  const branch = opts.branch ?? 'main'
  mock
    .on('POST', '/git/trees', { json: { sha: opts.newTreeSha ?? 'new-tree-sha' } })
    .on('POST', '/git/commits', { json: { sha: opts.newCommitSha ?? 'new-commit-sha' } })
    .on('PATCH', `/git/refs/heads/${branch}`, { json: { ref: `refs/heads/${branch}` } })
}

const notes = [makeNote({ id: 'note-1', name: 'MyNote' })]
const leaf = makeLeaf({ id: 'leaf-1', noteId: 'note-1', title: 'MyLeaf', content: 'fresh content' })

// ============================================
// バリデーション
// ============================================
describe('pushAllWithTreeAPI: validation', () => {
  it('returns E-1018 before any fetch when settings invalid', async () => {
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings({ token: '' }))
    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('E-1018')
    expect(mock.calls).toHaveLength(0)
  })
})

// ============================================
// golden path（既存リポ・初回 push 相当＝metadata 無し・リーフ新規）
// ============================================
describe('pushAllWithTreeAPI: golden path (existing repo, changed leaf)', () => {
  it('walks repo->ref->commit->tree then POST tree, POST commit, PATCH ref', async () => {
    stageExistingRepo({ treeEntries: [] }) // 空 tree = metadata 無し = 初回相当
    stageWriteSequence({ newCommitSha: 'commit-XYZ' })

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())

    expect(res.success).toBe(true)
    expect(res.message).toBe('github.pushOk')
    expect(res.commitSha).toBe('commit-XYZ')
    expect(res.changedLeafCount).toBe(1)
    expect(res.changedArchiveLeafCount).toBe(0)
    expect(res.metadataOnlyChanged).toBe(false)

    // 呼び出し列の順序と method を pin
    const seq = mock.calls.map((c) => `${c.method} ${c.url.replace(/\?t=\d+/, '')}`)
    expect(seq).toEqual([
      'GET https://api.github.com/repos/owner/repo',
      'GET https://api.github.com/repos/owner/repo/git/ref/heads/main',
      'GET https://api.github.com/repos/owner/repo/git/commits/head-commit-sha',
      'GET https://api.github.com/repos/owner/repo/git/trees/base-tree-sha?recursive=1',
      'POST https://api.github.com/repos/owner/repo/git/trees',
      'POST https://api.github.com/repos/owner/repo/git/commits',
      'PATCH https://api.github.com/repos/owner/repo/git/refs/heads/main',
      // #317: 診断ログ用の ref 読み直し（記録専用）
      'GET https://api.github.com/repos/owner/repo/git/ref/heads/main',
    ])
  })

  it('sends Authorization: Bearer <token> and JSON content-type on the repo fetch', async () => {
    stageExistingRepo({ treeEntries: [] })
    stageWriteSequence({})
    await pushAllWithTreeAPI([leaf], notes, makeSettings())
    const repoCall = mock.firstCall('GET', REPO)
    expect(repoCall!.headers.Authorization).toBe('Bearer test-token')
    expect(repoCall!.headers['Content-Type']).toBe('application/json')
    // ref/commit/tree は cache: no-store でないものもあるが repo と ref は no-store
    expect(repoCall!.cache).toBe('no-store')
    expect(mock.firstCall('GET', '/git/ref/heads/main')!.cache).toBe('no-store')
  })

  it('POST /git/trees includes leaf content as a blob entry (empty base tree: no base_tree)', async () => {
    stageExistingRepo({ treeEntries: [] })
    stageWriteSequence({})
    await pushAllWithTreeAPI([leaf], notes, makeSettings())

    const treeCall = mock.firstCall('POST', '/git/trees')
    expect(treeCall).toBeDefined()
    // base が空なら base_tree は使わない（全ファイル明示。#426 の差分は base にファイルがあるときだけ）
    expect('base_tree' in treeCall!.body).toBe(false)
    const items: any[] = treeCall!.body.tree
    const leafItem = items.find((i) => i.path === '.agasteer/notes/MyNote/MyLeaf.md')
    expect(leafItem).toMatchObject({
      path: '.agasteer/notes/MyNote/MyLeaf.md',
      mode: '100644',
      type: 'blob',
      content: 'fresh content',
    })
    // metadata.json も tree に含まれ、pushCount は 0->1 にインクリメントされる
    const metaItem = items.find((i) => i.path === '.agasteer/notes/metadata.json')
    expect(metaItem).toBeDefined()
    const writtenMeta = JSON.parse(metaItem.content)
    expect(writtenMeta.pushCount).toBe(1)
    expect(writtenMeta.leaves['MyNote/MyLeaf.md']).toMatchObject({ id: 'leaf-1', order: 0 })
    expect(writtenMeta.notes['MyNote']).toMatchObject({ id: 'note-1', order: 0 })
    // ノートとルートの .gitkeep が含まれる
    expect(items.some((i) => i.path === '.agasteer/notes/.gitkeep')).toBe(true)
    expect(items.some((i) => i.path === '.agasteer/notes/MyNote/.gitkeep')).toBe(true)
  })

  it('POST /git/commits has parents=[HEAD sha], the new tree sha and the agasteer author/committer', async () => {
    stageExistingRepo({ headSha: 'head-commit-sha', treeEntries: [] })
    stageWriteSequence({ newTreeSha: 'tree-NEW' })
    await pushAllWithTreeAPI([leaf], notes, makeSettings())

    const commitCall = mock.firstCall('POST', '/git/commits')
    expect(commitCall!.body.tree).toBe('tree-NEW')
    expect(commitCall!.body.parents).toEqual(['head-commit-sha'])
    expect(commitCall!.body.message).toBe('Agasteer pushed notes')
    expect(commitCall!.body.author).toEqual({
      name: 'agasteer',
      email: 'agasteer@users.noreply.github.com',
    })
    expect(commitCall!.body.committer).toEqual({
      name: 'agasteer',
      email: 'agasteer@users.noreply.github.com',
    })
  })

  it('PATCH ref uses the new commit sha without force (#387: fast-forward only)', async () => {
    stageExistingRepo({ treeEntries: [] })
    stageWriteSequence({ newCommitSha: 'commit-NEW' })
    await pushAllWithTreeAPI([leaf], notes, makeSettings())

    const patchCall = mock.firstCall('PATCH', '/git/refs/heads/main')
    expect(patchCall!.body).toEqual({ sha: 'commit-NEW' })
  })

  it('respects a non-default branch name across ref, commit-parent and patch', async () => {
    stageExistingRepo({ branch: 'develop', treeEntries: [] })
    stageWriteSequence({ branch: 'develop' })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.success).toBe(true)
    expect(mock.firstCall('GET', '/git/ref/heads/develop')).toBeDefined()
    expect(mock.firstCall('PATCH', '/git/refs/heads/develop')).toBeDefined()
  })
})

// ============================================
// 差分判定（変更なし → early return / push スキップ）
// ============================================
describe('pushAllWithTreeAPI: no-change short circuit', () => {
  it('returns github.noChanges and skips tree/commit/ref when nothing changed', async () => {
    // 既存 tree に、同じ content のリーフ blob と一致する metadata.json を仕込む
    const leafPath = '.agasteer/notes/MyNote/MyLeaf.md'
    const leafSha = await calculateGitBlobSha('fresh content')
    // 既存 metadata はこのリーフ/ノートを既に含む（差分ゼロにするため）
    const existingMeta = {
      version: 1,
      pushCount: 5,
      notes: { MyNote: { id: 'note-1', order: 0 } },
      leaves: { 'MyNote/MyLeaf.md': { id: 'leaf-1', updatedAt: 1000, order: 0 } },
    }
    const metaSha = 'meta-blob-sha'
    stageExistingRepo({
      treeEntries: [
        { path: leafPath, sha: leafSha },
        { path: '.agasteer/notes/metadata.json', sha: metaSha },
      ],
    })
    // metadata.json の blob 取得
    mock.on('GET', `/git/blobs/${metaSha}`, {
      json: { content: b64(JSON.stringify(existingMeta)) },
    })

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())

    expect(res.success).toBe(true)
    expect(res.message).toBe('github.noChanges')
    expect(res.commitSha).toBe('head-commit-sha')
    // write 系は一切呼ばれない
    expect(mock.callsMatching('POST', '/git/trees')).toHaveLength(0)
    expect(mock.callsMatching('POST', '/git/commits')).toHaveLength(0)
    expect(mock.callsMatching('PATCH', '/git/refs/heads/main')).toHaveLength(0)
  })

  it('reuses the existing blob sha (does not resend content) for an unchanged leaf when metadata differs', async () => {
    // リーフ content は不変だが metadata 差分（pushCount 以外）を作って push を発火させる
    const leafPath = '.agasteer/notes/MyNote/MyLeaf.md'
    const leafSha = await calculateGitBlobSha('fresh content')
    // 既存 metadata はリーフ未登録 → metadata 差分が出る
    const existingMeta = { version: 1, pushCount: 2, notes: {}, leaves: {} }
    const metaSha = 'meta-blob-sha2'
    stageExistingRepo({
      treeEntries: [
        { path: leafPath, sha: leafSha },
        { path: '.agasteer/notes/metadata.json', sha: metaSha },
      ],
    })
    mock.on('GET', `/git/blobs/${metaSha}`, {
      json: { content: b64(JSON.stringify(existingMeta)) },
    })
    stageWriteSequence({})

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.success).toBe(true)
    // リーフ自体は変更なし扱い → changedLeafCount 0、metadataOnlyChanged true
    expect(res.changedLeafCount).toBe(0)
    expect(res.metadataOnlyChanged).toBe(true)

    const treeCall = mock.firstCall('POST', '/git/trees')
    // #426: base_tree ＋差分。変わらないリーフは送らず、base_tree が保持する（content も sha も送らない・消さない）
    expect(treeCall!.body.base_tree).toBe('base-tree-sha')
    const items: any[] = treeCall!.body.tree
    expect(items.find((i) => i.path === leafPath)).toBeUndefined()
    // pushCount は existing(2) + 1 = 3
    const metaItem = items.find((i) => i.path === '.agasteer/notes/metadata.json')
    expect(JSON.parse(metaItem.content).pushCount).toBe(3)
  })
})

// ============================================
// 既存の metadata.json が JSON として読めない（#394）
// ============================================
describe('pushAllWithTreeAPI: existing metadata.json is broken (#394)', () => {
  const META_PATH = '.agasteer/notes/metadata.json'

  /** blob の内容 text を tree の SHA として登録する（一致 = リモートのファイル自体が壊れている） */
  async function stageWithMetadataBlob(text: string, treeSha: string | 'match') {
    const sha = treeSha === 'match' ? await calculateGitBlobSha(text) : treeSha
    stageExistingRepo({ treeEntries: [{ path: META_PATH, sha }] })
    mock.on('GET', `/git/blobs/${sha}`, { json: { content: b64(text) } })
    return sha
  }

  it.each(['not json{{{', 'null'])(
    'rewrites it with defaults when the blob SHA matches the tree (%s)',
    async (text) => {
      await stageWithMetadataBlob(text, 'match')
      stageWriteSequence({})
      const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
      expect(res.success).toBe(true)
      const items: any[] = mock.firstCall('POST', '/git/trees')!.body.tree
      const meta = JSON.parse(items.find((i) => i.path === META_PATH).content)
      // 壊れた値の pushCount は分からないので 0 から数える（0 -> 1）
      expect(meta.pushCount).toBe(1)
      expect(meta.notes.MyNote).toMatchObject({ id: 'note-1' })
    }
  )

  it('still aborts with E-1010 when the blob SHA does not match the tree (possibly corrupted in transit)', async () => {
    await stageWithMetadataBlob('not json{{{', 'some-other-sha')
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('E-1010')
    expect(mock.firstCall('POST', '/git/trees')).toBeUndefined()
  })

  it('still aborts with E-1010 when the blob response is unreadable (content missing)', async () => {
    stageExistingRepo({ treeEntries: [{ path: META_PATH, sha: 'meta-sha' }] })
    mock.on('GET', '/git/blobs/meta-sha', { json: {} })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('E-1010')
    expect(mock.firstCall('POST', '/git/trees')).toBeUndefined()
  })

  it('still aborts with E-1010 when the blob content is not valid base64', async () => {
    stageExistingRepo({ treeEntries: [{ path: META_PATH, sha: 'meta-sha' }] })
    mock.on('GET', '/git/blobs/meta-sha', { json: { content: '%%%not base64%%%' } })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('E-1010')
    expect(mock.firstCall('POST', '/git/trees')).toBeUndefined()
  })
})

// ============================================
// 空リポジトリ / 初回 push（ref 404|409）
// ============================================
describe('pushAllWithTreeAPI: empty repository', () => {
  it('initializes via Contents .gitkeep then writes a commit with empty parents', async () => {
    mock
      .on('GET', REPO, { json: { default_branch: 'main' } })
      .on('GET', '/git/ref/heads/main', { status: 409, json: {} })
      // Contents PUT .gitkeep -> commit + tree sha
      .on('PUT', '/contents/.gitkeep', {
        json: { commit: { sha: 'init-commit-sha', tree: { sha: 'init-tree-sha' } } },
      })
      // 既存 tree 取得（init-tree-sha） -> 空
      .on('GET', '/git/trees/init-tree-sha?recursive=1', { json: { truncated: false, tree: [] } })
    stageWriteSequence({})

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.success).toBe(true)
    expect(res.message).toBe('github.pushOk')

    // 初回コミットは parents が init-commit-sha（Contents API が作ったコミット）
    const commitCall = mock.firstCall('POST', '/git/commits')
    expect(commitCall!.body.parents).toEqual(['init-commit-sha'])
    // .gitkeep 初期化 PUT のボディ
    const initPut = mock.firstCall('PUT', '/contents/.gitkeep')
    expect(initPut!.body.message).toBe('Initialize repository')
    expect(initPut!.body.content).toBe('')
  })

  it('returns E-1004 when the .gitkeep init PUT fails', async () => {
    mock
      .on('GET', REPO, { json: { default_branch: 'main' } })
      .on('GET', '/git/ref/heads/main', { status: 404, json: {} })
      .on('PUT', '/contents/.gitkeep', { status: 500, json: {} })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('E-1004')
  })
})

// ============================================
// rate-limit / error 分岐
// ============================================
describe('pushAllWithTreeAPI: rate-limit and error branches', () => {
  it('returns rateLimited E-1001 when the repo fetch is rate limited (403 remaining 0)', async () => {
    mock.on('GET', REPO, {
      status: 403,
      json: {},
      headers: { 'X-RateLimit-Remaining': '0' },
    })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.message).toBe('github.rateLimited')
    expect(res.errorCode).toBe('E-1001')
    expect(res.rateLimitInfo?.isRateLimited).toBe(true)
    expect(res.httpStatus).toBe(403)
  })

  it('returns repoFetchFailed E-1002 on a non-ok, non-rate-limited repo response (e.g. 403 with quota left = permission)', async () => {
    mock.on('GET', REPO, {
      status: 403,
      json: {},
      headers: { 'X-RateLimit-Remaining': '50' },
    })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.message).toBe('github.repoFetchFailed')
    expect(res.errorCode).toBe('E-1002')
  })

  it('returns rateLimited E-1003 when the ref fetch is rate limited', async () => {
    mock.on('GET', REPO, { json: { default_branch: 'main' } }).on('GET', '/git/ref/heads/main', {
      status: 403,
      json: {},
      headers: { 'X-RateLimit-Remaining': '0' },
    })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1003')
    expect(res.message).toBe('github.rateLimited')
  })

  it('returns branchFetchFailed E-1005 on a non-empty, non-ok ref response', async () => {
    mock
      .on('GET', REPO, { json: { default_branch: 'main' } })
      .on('GET', '/git/ref/heads/main', { status: 500, json: {} })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1005')
    expect(res.message).toBe('github.branchFetchFailed')
  })

  it('returns commitFetchFailed E-1007 when the commit fetch fails', async () => {
    mock
      .on('GET', REPO, { json: { default_branch: 'main' } })
      .on('GET', '/git/ref/heads/main', { json: { object: { sha: 'h' } } })
      .on('GET', '/git/commits/h', { status: 500, json: {} })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1007')
    expect(res.message).toBe('github.commitFetchFailed')
  })

  it('returns treeCreateFailed E-1012 when POST /git/trees fails', async () => {
    stageExistingRepo({ treeEntries: [] })
    mock.on('POST', '/git/trees', { status: 500, json: {} })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1012')
    expect(res.message).toBe('github.treeCreateFailed')
  })

  it('returns commitCreateFailed E-1014 when POST /git/commits fails', async () => {
    stageExistingRepo({ treeEntries: [] })
    mock
      .on('POST', '/git/trees', { json: { sha: 'nt' } })
      .on('POST', '/git/commits', { status: 422, json: {} })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1014')
    expect(res.message).toBe('github.commitCreateFailed')
  })

  it('returns branchUpdateFailed when PATCH ref fails with a non-422 status (not a race)', async () => {
    stageExistingRepo({ treeEntries: [] })
    mock
      .on('POST', '/git/trees', { json: { sha: 'nt' } })
      .on('POST', '/git/commits', { json: { sha: 'nc' } })
      .on('PATCH', '/git/refs/heads/main', { status: 409, json: { message: 'Conflict' } })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1016')
    expect(res.message).toBe('github.branchUpdateFailed')
    expect(res.raced).toBeUndefined()
  })

  it('treats a non-fast-forward 422 as a race (pushRaced, raced: true) (#387)', async () => {
    stageExistingRepo({ treeEntries: [] })
    mock
      .on('POST', '/git/trees', { json: { sha: 'nt' } })
      .on('POST', '/git/commits', { json: { sha: 'nc' } })
      .on('PATCH', '/git/refs/heads/main', {
        status: 422,
        json: { message: 'Update is not a fast forward' },
      })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.success).toBe(false)
    expect(res.message).toBe('github.pushRaced')
    expect(res.raced).toBe(true)
    expect(res.commitSha).toBeUndefined()
  })

  it.each([
    ['Reference cannot be updated', { message: 'Reference cannot be updated' }],
    ['an empty body', {}],
    ['other wording', { message: 'Something else' }],
  ])('treats a ref-update 422 with %s as a race candidate (#422)', async (_label, json) => {
    stageExistingRepo({ treeEntries: [] })
    mock
      .on('POST', '/git/trees', { json: { sha: 'nt' } })
      .on('POST', '/git/commits', { json: { sha: 'nc' } })
      .on('PATCH', '/git/refs/heads/main', { status: 422, json })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.message).toBe('github.pushRaced')
    expect(res.raced).toBe(true)
  })

  it('returns networkError E-1017 when a fetch throws mid-sequence', async () => {
    // repo ok, ref not queued -> throws -> caught
    mock.on('GET', REPO, { json: { default_branch: 'main' } })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1017')
    expect(res.message).toBe('github.networkError')
  })

  it('throws-and-catches (E-1017) when the existing tree is truncated', async () => {
    stageExistingRepo({ treeEntries: [], truncated: true })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    // truncated は throw new Error → 関数の try/catch で E-1017 に化ける（現状挙動を pin）
    expect(res.errorCode).toBe('E-1017')
    expect(res.message).toBe('github.networkError')
  })
})

// ============================================
// options オーバーロード + アーカイブ
// ============================================
describe('pushAllWithTreeAPI: options overload + archive', () => {
  it('accepts the PushOptions object form and writes archive metadata + leaves', async () => {
    const archiveNotes = [makeNote({ id: 'anote-1', name: 'ArchNote' })]
    const archiveLeaf = makeLeaf({
      id: 'aleaf-1',
      noteId: 'anote-1',
      title: 'ArchLeaf',
      content: 'archived body',
    })
    stageExistingRepo({ treeEntries: [] })
    stageWriteSequence({})

    const res = await pushAllWithTreeAPI({
      leaves: [leaf],
      notes,
      settings: makeSettings(),
      archiveLeaves: [archiveLeaf],
      archiveNotes,
      isArchiveLoaded: true,
    })

    expect(res.success).toBe(true)
    expect(res.changedArchiveLeafCount).toBe(1)

    const items: any[] = mock.firstCall('POST', '/git/trees')!.body.tree
    const archLeafItem = items.find((i) => i.path === '.agasteer/archive/ArchNote/ArchLeaf.md')
    expect(archLeafItem).toMatchObject({ content: 'archived body', mode: '100644', type: 'blob' })
    const archMetaItem = items.find((i) => i.path === '.agasteer/archive/metadata.json')
    expect(archMetaItem).toBeDefined()
    const archMeta = JSON.parse(archMetaItem.content)
    expect(archMeta.leaves['ArchNote/ArchLeaf.md']).toMatchObject({ id: 'aleaf-1' })
  })

  it('preserves existing archive files when the archive is not loaded', async () => {
    stageExistingRepo({
      treeEntries: [{ path: '.agasteer/archive/Old/keep.md', sha: 'old-archive-sha' }],
    })
    stageWriteSequence({})
    const res = await pushAllWithTreeAPI({
      leaves: [leaf],
      notes,
      settings: makeSettings(),
      isArchiveLoaded: false,
    })
    expect(res.success).toBe(true)
    const body = mock.firstCall('POST', '/git/trees')!.body
    // #426: base_tree が既存 sha のまま保持する（content 再送なし・sha: null で消さない＝項目を送らない）
    expect(body.base_tree).toBe('base-tree-sha')
    expect(body.tree.find((i: any) => i.path === '.agasteer/archive/Old/keep.md')).toBeUndefined()
  })

  it('preserves non-.agasteer files (e.g. README) in the new tree', async () => {
    stageExistingRepo({
      treeEntries: [{ path: 'README.md', sha: 'readme-sha' }],
    })
    stageWriteSequence({})
    await pushAllWithTreeAPI([leaf], notes, makeSettings())
    const body = mock.firstCall('POST', '/git/trees')!.body
    // #426: base_tree が保持する（項目を送らない＝上書きも sha: null の削除もしない）
    expect(body.base_tree).toBe('base-tree-sha')
    expect(body.tree.find((i: any) => i.path === 'README.md')).toBeUndefined()
  })
})

// ============================================
// onProgress カウントダウン（#238）
// ============================================
describe('pushAllWithTreeAPI: onProgress countdown (#238)', () => {
  /** onProgress に渡された残りステージ数の列を返す */
  const stagesOf = (spy: ReturnType<typeof vi.fn>) => spy.mock.calls.map((c) => c[0])

  /** options 形式で onProgress spy 付きの push を実行する */
  const pushWithProgress = (onProgress: ReturnType<typeof vi.fn>) =>
    pushAllWithTreeAPI({ leaves: [leaf], notes, settings: makeSettings(), onProgress })

  it('通常 Push: onProgress が [5,4,3,2,1] の順で各1回ずつ呼ばれる', async () => {
    stageExistingRepo({ treeEntries: [] })
    stageWriteSequence({})
    const onProgress = vi.fn()

    const res = await pushWithProgress(onProgress)

    expect(res.success).toBe(true)
    expect(stagesOf(onProgress)).toEqual([5, 4, 3, 2, 1])
  })

  it('空リポ（ref 409）: 初期化経路は「5」に含めるため [5,3,2,1]（4 が呼ばれない）', async () => {
    mock
      .on('GET', REPO, { json: { default_branch: 'main' } })
      .on('GET', '/git/ref/heads/main', { status: 409, json: {} })
      .on('PUT', '/contents/.gitkeep', {
        json: { commit: { sha: 'init-commit-sha', tree: { sha: 'init-tree-sha' } } },
      })
      .on('GET', '/git/trees/init-tree-sha?recursive=1', { json: { truncated: false, tree: [] } })
    stageWriteSequence({})
    const onProgress = vi.fn()

    const res = await pushWithProgress(onProgress)

    expect(res.success).toBe(true)
    expect(stagesOf(onProgress)).toEqual([5, 3, 2, 1])
  })

  it('空リポ（ref 404）: 409 と同じく [5,3,2,1]', async () => {
    mock
      .on('GET', REPO, { json: { default_branch: 'main' } })
      .on('GET', '/git/ref/heads/main', { status: 404, json: {} })
      .on('PUT', '/contents/.gitkeep', {
        json: { commit: { sha: 'init-commit-sha', tree: { sha: 'init-tree-sha' } } },
      })
      .on('GET', '/git/trees/init-tree-sha?recursive=1', { json: { truncated: false, tree: [] } })
    stageWriteSequence({})
    const onProgress = vi.fn()

    const res = await pushWithProgress(onProgress)

    expect(res.success).toBe(true)
    expect(stagesOf(onProgress)).toEqual([5, 3, 2, 1])
  })

  it('noChanges 早期 return: [5,4] で打ち切り・success:true', async () => {
    const leafPath = '.agasteer/notes/MyNote/MyLeaf.md'
    const leafSha = await calculateGitBlobSha('fresh content')
    const existingMeta = {
      version: 1,
      pushCount: 5,
      notes: { MyNote: { id: 'note-1', order: 0 } },
      leaves: { 'MyNote/MyLeaf.md': { id: 'leaf-1', updatedAt: 1000, order: 0 } },
    }
    const metaSha = 'meta-blob-sha'
    stageExistingRepo({
      treeEntries: [
        { path: leafPath, sha: leafSha },
        { path: '.agasteer/notes/metadata.json', sha: metaSha },
      ],
    })
    mock.on('GET', `/git/blobs/${metaSha}`, {
      json: { content: b64(JSON.stringify(existingMeta)) },
    })
    const onProgress = vi.fn()

    const res = await pushWithProgress(onProgress)

    expect(res.success).toBe(true)
    expect(res.message).toBe('github.noChanges')
    expect(stagesOf(onProgress)).toEqual([5, 4])
  })

  it('repo fetch 500: [5] のみで失敗 return', async () => {
    mock.on('GET', REPO, { status: 500, json: {} })
    const onProgress = vi.fn()

    const res = await pushWithProgress(onProgress)

    expect(res.success).toBe(false)
    expect(stagesOf(onProgress)).toEqual([5])
  })

  it('commit fetch 失敗（E-1007）: [5,4] のみ', async () => {
    mock
      .on('GET', REPO, { json: { default_branch: 'main' } })
      .on('GET', '/git/ref/heads/main', { json: { object: { sha: 'h' } } })
      .on('GET', '/git/commits/h', { status: 500, json: {} })
    const onProgress = vi.fn()

    const res = await pushWithProgress(onProgress)

    expect(res.errorCode).toBe('E-1007')
    expect(stagesOf(onProgress)).toEqual([5, 4])
  })

  it('new tree POST 失敗（E-1012）: [5,4,3] のみ', async () => {
    stageExistingRepo({ treeEntries: [] })
    mock.on('POST', '/git/trees', { status: 500, json: {} })
    const onProgress = vi.fn()

    const res = await pushWithProgress(onProgress)

    expect(res.errorCode).toBe('E-1012')
    expect(stagesOf(onProgress)).toEqual([5, 4, 3])
  })

  it('fetch reject（ネットワーク例外）: 到達済みステージのみで networkError return（unhandled にならない）', async () => {
    // repo は応答するが ref がキュー未登録 → fetch mock が throw → E-1017 に化ける
    mock.on('GET', REPO, { json: { default_branch: 'main' } })
    const onProgress = vi.fn()

    const res = await pushWithProgress(onProgress)

    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('E-1017')
    expect(res.message).toBe('github.networkError')
    expect(stagesOf(onProgress)).toEqual([5])
  })

  it('onProgress が毎回 throw しても Push は成功し、5回呼ばれ、warn のみで error は出ない', async () => {
    stageExistingRepo({ treeEntries: [] })
    stageWriteSequence({})
    const onProgress = vi.fn(() => {
      throw new Error('progress observer broke')
    })

    const res = await pushWithProgress(onProgress)

    // コールバックの例外は Push 本体を巻き込まない（networkError 誤判定しない）
    expect(res.success).toBe(true)
    expect(res.message).toBe('github.pushOk')
    expect(onProgress).toHaveBeenCalledTimes(5)
    expect(console.warn).toHaveBeenCalledWith('Push progress callback threw:', expect.any(Error))
    expect(console.error).not.toHaveBeenCalled()
  })

  it('レガシー位置引数呼び（onProgress なし）: 従来どおり成功し例外なし', async () => {
    stageExistingRepo({ treeEntries: [] })
    stageWriteSequence({})

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())

    expect(res.success).toBe(true)
    expect(res.message).toBe('github.pushOk')
  })
})

// ============================================
// #317: 診断ログ用の parentSha と ref 読み直し（記録専用・戻り値を変えない）
// ============================================
describe('pushAllWithTreeAPI: 診断ログ連携 (#317)', () => {
  const REF_URL = '/git/ref/heads/main'
  const refGets = () => mock.callsMatching('GET', REF_URL)

  it('成功時の戻り値に parentSha（Push 開始時に読んだ HEAD）が付き、既存フィールドは不変', async () => {
    stageExistingRepo({ treeEntries: [] })
    stageWriteSequence({ newCommitSha: 'commit-XYZ' })
    mock.on('GET', REF_URL, { json: { object: { sha: 'commit-XYZ' } } })

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())

    expect(res).toEqual({
      success: true,
      message: 'github.pushOk',
      changedLeafCount: 1,
      changedArchiveLeafCount: 0,
      metadataOnlyChanged: false,
      commitSha: 'commit-XYZ',
      parentSha: 'head-commit-sha',
    })
  })

  it('ref 読み直しの GET が reject（キュー無し）しても戻り値は不変で success', async () => {
    stageExistingRepo({ treeEntries: [] })
    stageWriteSequence({ newCommitSha: 'commit-XYZ' })
    // 読み直し用の応答は仕込まない → fetch が throw する

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())

    expect(res.success).toBe(true)
    expect(res.commitSha).toBe('commit-XYZ')
    expect(res.parentSha).toBe('head-commit-sha')
    expect(refGets()).toHaveLength(2)
  })

  it.each([404, 403, 429, 500])('ref 読み直しが HTTP %i でも戻り値は不変', async (status) => {
    stageExistingRepo({ treeEntries: [] })
    stageWriteSequence({ newCommitSha: 'commit-XYZ' })
    mock.on('GET', REF_URL, { status, json: { message: 'x' } })

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())

    expect(res.success).toBe(true)
    expect(res.message).toBe('github.pushOk')
    expect(res.commitSha).toBe('commit-XYZ')
  })

  it('ref 読み直しの応答が返らなくても戻り値は遅れない（await していない）', async () => {
    stageExistingRepo({ treeEntries: [] })
    stageWriteSequence({ newCommitSha: 'commit-XYZ' })
    // 永久に resolve しない gate
    mock.on('GET', REF_URL, {
      json: { object: { sha: 'commit-XYZ' } },
      gate: new Promise(() => {}),
    })

    const res = await Promise.race([
      pushAllWithTreeAPI([leaf], notes, makeSettings()),
      new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 1000)),
    ])

    expect(res).not.toBe('timeout')
    expect((res as any).success).toBe(true)
  })

  it('読み直しは PATCH の後に cache: no-store の GET で 1 回だけ走る', async () => {
    stageExistingRepo({ treeEntries: [] })
    stageWriteSequence({ newCommitSha: 'commit-XYZ' })
    mock.on('GET', REF_URL, { json: { object: { sha: 'commit-XYZ' } } })

    await pushAllWithTreeAPI([leaf], notes, makeSettings())

    expect(refGets()).toHaveLength(2) // Push 開始時 + 読み直し
    expect(refGets()[1].cache).toBe('no-store')
    const patchIdx = mock.calls.findIndex((c) => c.method === 'PATCH')
    const verifyIdx = mock.calls.lastIndexOf(refGets()[1])
    expect(verifyIdx).toBeGreaterThan(patchIdx)
  })

  it('noChanges 経路では ref 読み直しが走らず、parentSha は付けない（HEAD の親は不明。#316）', async () => {
    const leafPath = '.agasteer/notes/MyNote/MyLeaf.md'
    const leafSha = await calculateGitBlobSha('fresh content')
    const existingMeta = {
      version: 1,
      pushCount: 5,
      notes: { MyNote: { id: 'note-1', order: 0 } },
      leaves: { 'MyNote/MyLeaf.md': { id: 'leaf-1', updatedAt: 1000, order: 0 } },
    }
    stageExistingRepo({
      treeEntries: [
        { path: leafPath, sha: leafSha },
        { path: '.agasteer/notes/metadata.json', sha: 'meta-blob-sha' },
      ],
    })
    mock.on('GET', '/git/blobs/meta-blob-sha', {
      json: { content: b64(JSON.stringify(existingMeta)) },
    })

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())

    expect(res.message).toBe('github.noChanges')
    expect(res.commitSha).toBe('head-commit-sha')
    // HEAD は自分の作ったコミットではないため、その親を名乗らない
    expect(res.parentSha).toBeUndefined()
    expect(refGets()).toHaveLength(1)
  })

  it('失敗（PATCH ref 失敗）では parentSha を付けず、読み直しも走らない', async () => {
    stageExistingRepo({ treeEntries: [] })
    mock
      .on('POST', '/git/trees', { json: { sha: 't' } })
      .on('POST', '/git/commits', { json: { sha: 'c' } })
      .on('PATCH', '/git/refs/heads/main', { status: 500, json: { message: 'x' } })

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())

    expect(res.success).toBe(false)
    expect(res.parentSha).toBeUndefined()
    expect(refGets()).toHaveLength(1)
  })
})

// ============================================
// #326: 既存 tree の取得失敗は中止する
// ============================================
describe('pushAllWithTreeAPI: 既存 tree の取得失敗 (#326)', () => {
  /** 既存 tree の GET だけ指定の応答にし、書き込み系は成功する状態を仕込む */
  function stageTreeResponse(spec: Parameters<FetchMock['on']>[2]) {
    mock
      .on('GET', REPO, { json: { default_branch: 'main' } })
      .on('GET', '/git/ref/heads/main', { json: { object: { sha: 'h' } } })
      .on('GET', '/git/commits/h', { json: { tree: { sha: 'bt' } } })
      .on('GET', '/git/trees/bt?recursive=1', spec)
    stageWriteSequence({})
  }
  const writes = () => mock.calls.filter((c) => c.method !== 'GET')

  it.each([403, 404, 409, 422, 500, 502])(
    'HTTP %i なら E-1019 で中止し、何も書き込まない',
    async (status) => {
      stageTreeResponse({ status, json: { message: 'x' } })
      const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
      expect(res).toEqual({
        success: false,
        message: 'github.treeFetchFailed',
        errorCode: 'E-1019',
        httpStatus: status,
      })
      expect(writes()).toHaveLength(0)
    }
  )

  it('レート制限は従来どおり E-1008', async () => {
    stageTreeResponse({ status: 429, json: {} })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1008')
    expect(writes()).toHaveLength(0)
  })

  it('200 でも tree 配列が無ければ E-1019 で中止する', async () => {
    stageTreeResponse({ json: {} })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1019')
    expect(writes()).toHaveLength(0)
  })

  it('200 の本文が JSON でなければ中止する（E-1017）', async () => {
    stageTreeResponse({ text: '<html>' })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1017')
    expect(writes()).toHaveLength(0)
  })

  it('空リポ初期化の直後の tree 取得失敗も中止する', async () => {
    mock
      .on('GET', REPO, { json: { default_branch: 'main' } })
      .on('GET', '/git/ref/heads/main', { status: 404, json: {} })
      .on('PUT', '/contents/.gitkeep', {
        json: { commit: { sha: 'ic', tree: { sha: 'it' } } },
      })
      .on('GET', '/git/trees/it?recursive=1', { status: 500, json: {} })
    stageWriteSequence({})
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1019')
    expect(mock.callsMatching('POST', '/git/')).toHaveLength(0)
    expect(mock.callsMatching('PATCH', '/git/refs/')).toHaveLength(0)
  })

  it('archive metadata の取得に失敗しても、未ロードの archive は既存 sha のまま保持される', async () => {
    stageExistingRepo({
      treeEntries: [
        { path: '.agasteer/archive/metadata.json', sha: 'am-sha' },
        { path: '.agasteer/archive/Old/keep.md', sha: 'old-sha' },
      ],
    })
    mock.on('GET', '/git/blobs/am-sha', { status: 500, json: {} })
    stageWriteSequence({})
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.success).toBe(true)
    const body = mock.firstCall('POST', '/git/trees')!.body
    // #426: base_tree が既存 sha のまま保持する（項目を送らない＝上書きも sha: null の削除もしない）
    expect(body.base_tree).toBe('base-tree-sha')
    const items: any[] = body.tree
    expect(items.find((i) => i.path === '.agasteer/archive/metadata.json')).toBeUndefined()
    expect(items.find((i) => i.path === '.agasteer/archive/Old/keep.md')).toBeUndefined()
  })
})

// ============================================
// #326: POST /git/trees の 422 は同じ内容で 1 回だけ再試行する
// ============================================
describe('pushAllWithTreeAPI: POST /git/trees の 422 再試行 (#326)', () => {
  const treePosts = () => mock.callsMatching('POST', '/git/trees')
  const diag422 = () => recordDiagMock.mock.calls.filter((c) => c[0] === 'tree-unprocessable')
  const unprocessable = { status: 422, json: { message: 'Validation Failed' } }

  it('1 回目 422・2 回目成功なら、同じ内容で再送して Push を完了する', async () => {
    // base が空なので全エントリで送る（同じ内容の再送。差分で送るときは下の #426 のケース）
    stageExistingRepo({ treeEntries: [] })
    mock.on('POST', '/git/trees', unprocessable)
    stageWriteSequence({ newTreeSha: 'tree-2', newCommitSha: 'commit-2' })

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())

    expect(res.success).toBe(true)
    expect(res.commitSha).toBe('commit-2')
    expect(treePosts()).toHaveLength(2)
    expect(treePosts()[1].rawBody).toBe(treePosts()[0].rawBody)
    expect(treePosts()[1].headers).toEqual(treePosts()[0].headers)
    expect(mock.firstCall('POST', '/git/commits')!.body.tree).toBe('tree-2')
    expect(diag422()).toEqual([
      ['tree-unprocessable', { reason: 'validation-failed', retry: 'success', retryStatus: 200 }],
    ])
    expect(console.warn).toHaveBeenCalledWith(
      'POST /git/trees returned 422:',
      JSON.stringify({ message: 'Validation Failed' })
    )
  })

  it('base_tree ＋差分の本文が 422 なら、再送は全エントリの本文に切り替えて Push を完了する (#426)', async () => {
    stageExistingRepo({ treeEntries: [{ path: 'README.md', sha: 'readme-sha' }] })
    mock.on('POST', '/git/trees', unprocessable)
    stageWriteSequence({ newTreeSha: 'tree-2', newCommitSha: 'commit-2' })

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())

    expect(res.success).toBe(true)
    expect(res.commitSha).toBe('commit-2')
    expect(treePosts()).toHaveLength(2)
    expect(treePosts()[0].body.base_tree).toBe('base-tree-sha')
    expect('base_tree' in treePosts()[1].body).toBe(false)
    // 全エントリ: 保持するファイルも SHA で含む
    expect(treePosts()[1].body.tree).toContainEqual({
      path: 'README.md',
      mode: '100644',
      type: 'blob',
      sha: 'readme-sha',
    })
    expect(treePosts()[1].headers).toEqual(treePosts()[0].headers)
    expect(mock.firstCall('POST', '/git/commits')!.body.tree).toBe('tree-2')
    expect(diag422()).toEqual([
      [
        'tree-unprocessable',
        { reason: 'validation-failed', retry: 'success', retryStatus: 200, retryBody: 'full' },
      ],
    ])
  })

  it('2 回とも 422 なら E-1012/422 で終わり、再試行は 1 回だけ', async () => {
    stageExistingRepo({ treeEntries: [] })
    mock
      .on('POST', '/git/trees', unprocessable)
      .on('POST', '/git/trees', { status: 422, json: { message: 'something else' } })
    // 3 回目があれば成功してしまう応答を置き、呼ばれないことを確かめる
    stageWriteSequence({})

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())

    expect(res.errorCode).toBe('E-1012')
    expect(res.httpStatus).toBe(422)
    expect(treePosts()).toHaveLength(2)
    expect(mock.callsMatching('POST', '/git/commits')).toHaveLength(0)
    expect(mock.callsMatching('PATCH', '/git/refs/')).toHaveLength(0)
    expect(diag422()).toEqual([
      [
        'tree-unprocessable',
        { reason: 'validation-failed', retry: 'failed', retryStatus: 422, retryReason: 'other' },
      ],
    ])
  })

  it('再試行がレート制限なら E-1011', async () => {
    stageExistingRepo({ treeEntries: [] })
    mock.on('POST', '/git/trees', unprocessable).on('POST', '/git/trees', { status: 429, json: {} })
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1011')
    expect(diag422()[0][1]).toMatchObject({ retry: 'failed', retryStatus: 429 })
  })

  it('再試行が通信例外なら E-1017 で、rejected を記録する', async () => {
    stageExistingRepo({ treeEntries: [] })
    mock.on('POST', '/git/trees', unprocessable) // 2 回目は応答なし → throw
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1017')
    expect(treePosts()).toHaveLength(2)
    expect(diag422()).toEqual([
      ['tree-unprocessable', { reason: 'validation-failed', retry: 'rejected' }],
    ])
  })

  it('Push のタイムアウトを過ぎた 422 は再試行しない', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    stageExistingRepo({ treeEntries: [] })
    mock.on('POST', '/git/trees', unprocessable)
    stageWriteSequence({})

    const res = await pushAllWithTreeAPI({
      leaves: [leaf],
      notes,
      settings: makeSettings(),
      onProgress: (remaining) => {
        // tree 送信の直前にタイムアウト分の時間が経過したことにする
        if (remaining === 3) now += PUSH_TIMEOUT_MS
      },
    })

    expect(res.errorCode).toBe('E-1012')
    expect(treePosts()).toHaveLength(1)
    expect(diag422()).toEqual([
      ['tree-unprocessable', { reason: 'validation-failed', retry: 'skipped' }],
    ])
  })

  it('422 以外の失敗は再試行せず、tree-unprocessable も記録しない', async () => {
    stageExistingRepo({ treeEntries: [] })
    mock.on('POST', '/git/trees', { status: 502, json: {} })
    stageWriteSequence({})
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.errorCode).toBe('E-1012')
    expect(treePosts()).toHaveLength(1)
    expect(diag422()).toHaveLength(0)
  })
})

// ============================================
// #326: truncated の中止と、遅れて届いた再試行の成功
// ============================================
describe('pushAllWithTreeAPI: truncated と再試行の期限 (#326)', () => {
  const writes = () => mock.calls.filter((c) => c.method !== 'GET')

  it('既存 tree が truncated なら E-1017 で中止し、何も書き込まない', async () => {
    stageExistingRepo({ treeEntries: [{ path: 'README.md', sha: 'r' }], truncated: true })
    stageWriteSequence({})
    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())
    expect(res.success).toBe(false)
    expect(res.errorCode).toBe('E-1017')
    expect(writes()).toHaveLength(0)
  })

  describe('再送の応答が遅れた場合', () => {
    const unprocessable = { status: 422, json: { message: 'Validation Failed' } }

    /** 再送の応答を返す直前に、時刻を Push 開始から elapsed ミリ秒後まで進める */
    async function pushWithRetryRespondingAt(elapsed: number) {
      const start = 1_000_000
      let now = start
      vi.spyOn(Date, 'now').mockImplementation(() => now)
      stageExistingRepo({ treeEntries: [] })
      mock.on('POST', '/git/trees', unprocessable)
      stageWriteSequence({})
      let posts = 0
      const inner = mock.fn
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await inner(input, init)
        if (init?.method === 'POST' && String(input).endsWith('/git/trees')) {
          posts++
          // 1 回目（422）は 20 秒、再送は elapsed の時点で応答する
          now = start + (posts === 1 ? 20_000 : elapsed)
        }
        return res
      })
      return pushAllWithTreeAPI([leaf], notes, makeSettings())
    }

    it('30 秒前に再送し、応答が 30 秒以降なら commit に進まず失敗にする', async () => {
      const res = await pushWithRetryRespondingAt(40_000)
      expect(res).toMatchObject({ success: false, errorCode: 'E-1012', httpStatus: 422 })
      expect(mock.callsMatching('POST', '/git/trees')).toHaveLength(2)
      expect(mock.callsMatching('POST', '/git/commits')).toHaveLength(0)
      expect(mock.callsMatching('PATCH', '/git/refs/')).toHaveLength(0)
      expect(recordDiagMock).toHaveBeenCalledWith('tree-unprocessable', {
        reason: 'validation-failed',
        retry: 'expired',
        retryStatus: 200,
      })
    })

    it('ちょうど 30 秒の応答も失敗にする', async () => {
      const res = await pushWithRetryRespondingAt(PUSH_TIMEOUT_MS)
      expect(res.success).toBe(false)
      expect(mock.callsMatching('POST', '/git/commits')).toHaveLength(0)
    })

    it('30 秒未満の応答なら Push を完了する', async () => {
      const res = await pushWithRetryRespondingAt(PUSH_TIMEOUT_MS - 1)
      expect(res.success).toBe(true)
      expect(mock.callsMatching('PATCH', '/git/refs/heads/main')).toHaveLength(1)
    })
  })
})

// ============================================
// #326: 全ファイルを削除して HEAD が空 tree のリポジトリ
// ============================================
describe('pushAllWithTreeAPI: HEAD が空 tree のリポジトリ (#326)', () => {
  it('空 tree の SHA は取得せず、既存ファイル無しとして Push できる', async () => {
    const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
    mock
      .on('GET', REPO, { json: { default_branch: 'main' } })
      .on('GET', '/git/ref/heads/main', { json: { object: { sha: 'h' } } })
      .on('GET', '/git/commits/h', { json: { tree: { sha: emptyTree } } })
      // 取得してしまった場合は 404（読み取り確認で観測した応答）
      .on('GET', `/git/trees/${emptyTree}`, { status: 404, json: {} })
    stageWriteSequence({})

    const res = await pushAllWithTreeAPI([leaf], notes, makeSettings())

    expect(res.success).toBe(true)
    expect(mock.callsMatching('GET', '/git/trees/')).toHaveLength(0)
    expect(mock.firstCall('POST', '/git/commits')!.body.parents).toEqual(['h'])
  })
})
