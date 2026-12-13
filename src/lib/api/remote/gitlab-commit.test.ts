/**
 * `GitLabRemote.commitTree` の応答の読み方（#381 / #360 PR 9）。偽リモートでは作りにくい応答の形
 * （本文の `message` が配列・オブジェクト・壊れた JSON、成功応答の `id` の欠け）を、fetch のスタブで固定する。
 * 通しの流れ（読み直し・`last_commit_id`・E コード）は `fake-remote/push-gitlab.test.ts`。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const diag = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock('../../diagnostics/record', () => ({ recordDiag: diag.fn }))

import { GitLabRemote } from './gitlab-remote'
import type { CommitTreePlan, RemoteTreeEntry } from './types'
import type { TreeItem } from '../github/push-tree'

const H0 = 'a'.repeat(40)
const NEW = 'b'.repeat(40)
const META = '.agasteer/notes/metadata.json'

afterEach(() => {
  vi.unstubAllGlobals()
  diag.fn.mockClear()
})

/** URL と method で振り分けるスタブ（照合値・読み直し・POST）。呼ばれる順序には依存しない */
function stub(post: () => Response) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return post()
    if (url.includes('/repository/branches/')) {
      return new Response(JSON.stringify({ commit: { id: H0 } }), { status: 200 })
    }
    if (url.includes('/repository/files/')) {
      return new Response(JSON.stringify({ last_commit_id: H0 }), { status: 200 })
    }
    throw new Error(`unexpected ${url}`)
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

const baseEntries: RemoteTreeEntry[] = [
  { path: '.agasteer/notes/a.md', mode: '100644', type: 'blob', sha: 'c'.repeat(40) },
]
const plan = (
  entries: TreeItem[] = [
    { path: '.agasteer/notes/a.md', mode: '100644', type: 'blob', content: 'v2' },
  ]
): CommitTreePlan => ({
  branch: 'main',
  baseCommitSha: H0,
  baseEntries,
  entries,
  startedAt: 0,
})
const remote = () => new GitLabRemote({ projectPath: 'g/p', token: 'secret' })
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('GitLabRemote.commitTree', () => {
  it('成功: id と parent_ids[0]。進捗は upload → commit → finalize', async () => {
    const fn = stub(() => json(201, { id: NEW, parent_ids: [H0] }))
    const stages: string[] = []
    const r = await remote().commitTree({ ...plan(), onStage: (s) => stages.push(s) })
    expect(r).toEqual({ kind: 'ok', commitSha: NEW, parentSha: H0 })
    expect(stages).toEqual(['upload', 'commit', 'finalize'])
    const post = fn.mock.calls.find(([, i]) => i?.method === 'POST')!
    expect(post[0]).toBe('https://gitlab.com/api/v4/projects/g%2Fp/repository/commits')
    expect(post[1]!.headers).toEqual({
      'PRIVATE-TOKEN': 'secret',
      'Content-Type': 'application/json',
    })
  })

  it('成功応答に id が無い・JSON でない → malformed（commit の段階）。診断 other（httpStatus 201。着地している可能性がある）', async () => {
    stub(() => json(201, { parent_ids: [H0] }))
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'malformed', httpStatus: 201 },
    })
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { httpStatus: 201, reason: 'other' }]])
    diag.fn.mockClear()
    stub(() => new Response('not json', { status: 201 }))
    expect(await remote().commitTree(plan())).toMatchObject({
      kind: 'failed',
      failure: { kind: 'malformed' },
    })
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { httpStatus: 201, reason: 'other' }]])
  })

  it('親が無い応答（parent_ids 欠け）は parentSha null（呼び出し側が成功扱いにしない）', async () => {
    stub(() => json(201, { id: NEW }))
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'ok',
      commitSha: NEW,
      parentSha: null,
    })
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', {
      httpStatus: 201,
      reason: 'parent-moved',
    })
  })

  it.each([
    ['文字列', 'The file has changed since you started editing it: x.md', 'file-changed'],
    ['配列', ['A file with this name already exists'], 'already-exists'],
    ['文字列（無いパス）', "A file with this name doesn't exist", 'missing'],
    [
      'オブジェクト',
      { base: ['9:reference update: reference does not point to expected object.'] },
      'ref-moved',
    ],
  ])('400 の message が%s でも、同時 Push の負けを raced にする', async (_n, message, reason) => {
    stub(() => json(400, { message }))
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'http', httpStatus: 400 },
      raced: true,
    })
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', { httpStatus: 400, reason })
  })

  it('本文が JSON でない 400 は一般の失敗（other）', async () => {
    stub(() => new Response('<html>bad gateway</html>', { status: 400 }))
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'http', httpStatus: 400 },
    })
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', { httpStatus: 400, reason: 'other' })
  })

  it('保護ブランチの拒否は ref の段階（E-1016 への写像）。記録に本文・パスを入れない', async () => {
    stub(() => json(403, { message: 'You are not allowed to push into this branch' }))
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'ref',
      failure: { kind: 'http', httpStatus: 403, protectedBranch: true },
    })
    expect(diag.fn.mock.calls).toEqual([
      ['commit-failed', { httpStatus: 403, reason: 'protected' }],
    ])
  })

  it.each([
    ['途中の ..', '.agasteer/notes/../evil.md'],
    ['.', '.agasteer/notes/./a.md'],
    ['空の段', '.agasteer/notes//a.md'],
  ])('%s を含むパスは送らない（通信もしない）', async (_n, path) => {
    const fn = stub(() => json(201, { id: NEW, parent_ids: [H0] }))
    const r = await remote().commitTree(
      plan([{ path, mode: '100644', type: 'blob', content: 'x' }])
    )
    expect(r).toEqual({ kind: 'failed', stage: 'commit', failure: { kind: 'malformed' } })
    expect(fn).not.toHaveBeenCalled()
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { reason: 'unsafe-path' }]])
  })

  it('目標に同じパスが 2 回あれば送らない（診断 duplicate-path。通信もしない）', async () => {
    const fn = stub(() => json(201, { id: NEW, parent_ids: [H0] }))
    const item = { path: '.agasteer/notes/a.md', mode: '100644', type: 'blob', content: 'x' }
    const r = await remote().commitTree(plan([item, { ...item, content: 'y' }]))
    expect(r).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'malformed', duplicatePath: true },
    })
    expect(fn).not.toHaveBeenCalled()
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { reason: 'duplicate-path' }]])
  })

  it('差分の不整合（内容の無い新しい SHA）は送らない（診断 self-check。通信もしない）', async () => {
    const fn = stub(() => json(201, { id: NEW, parent_ids: [H0] }))
    const r = await remote().commitTree(
      plan([{ path: '.agasteer/notes/new.md', mode: '100644', type: 'blob', sha: 'd'.repeat(40) }])
    )
    expect(r).toEqual({ kind: 'failed', stage: 'commit', failure: { kind: 'malformed' } })
    expect(fn).not.toHaveBeenCalled()
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { reason: 'self-check' }]])
  })

  it('基準コミットがあるのに H0 の tree が渡されなければ送らない', async () => {
    const fn = stub(() => json(201, { id: NEW, parent_ids: [H0] }))
    const { baseEntries: _omit, ...rest } = plan()
    expect(await remote().commitTree(rest)).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'malformed' },
    })
    expect(fn).not.toHaveBeenCalled()
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { reason: 'self-check' }]])
  })

  it('読み直しが失敗したら送らない（head の段階。GitHub の HEAD の取得と同じ写像に乗せる）', async () => {
    const fn = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') throw new Error('must not post')
      return json(503, { message: '503 Service Unavailable' })
    })
    vi.stubGlobal('fetch', fn)
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'head',
      failure: { kind: 'http', httpStatus: 503 },
    })
  })

  it('読み直しで基準コミットがあるのにブランチが空 → head の段階の 404', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/repository/branches/main')
          ? json(404, { message: '404 Branch Not Found' })
          : json(200, { default_branch: 'main', empty_repo: true })
      )
    )
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'head',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  it('metadata.json の照合値が応答に無ければ送らない', async () => {
    const fn = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') throw new Error('must not post')
      if (url.includes('/repository/files/')) return json(200, { blob_id: 'x' })
      return json(200, { commit: { id: H0 } })
    })
    vi.stubGlobal('fetch', fn)
    const metaBase: RemoteTreeEntry[] = [
      { path: META, mode: '100644', type: 'blob', sha: 'c'.repeat(40) },
    ]
    const r = await remote().commitTree({
      ...plan([{ path: META, mode: '100644', type: 'blob', content: '{"pushCount":2}' }]),
      baseEntries: metaBase,
    })
    expect(r).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'malformed', httpStatus: 200 },
    })
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { httpStatus: 200, reason: 'other' }]])
  })
})

/**
 * 観点表 T-C1〜C17。読み直し・照合値の読み取り・POST の応答を、それぞれ差し替えられるスタブ。
 * 既定はどれも成功（先端は H0、照合値は H0、POST は 201 で親が H0）
 */
function stubWith(over: {
  branch?: (init?: RequestInit) => Response
  project?: () => Response
  files?: (init?: RequestInit) => Response
  post?: () => Response
}) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST')
      return (over.post ?? (() => json(201, { id: NEW, parent_ids: [H0] })))()
    if (url.includes('/repository/branches/')) {
      return (over.branch ?? (() => json(200, { commit: { id: H0 } })))(init)
    }
    if (url.includes('/repository/files/')) {
      return (over.files ?? (() => json(200, { last_commit_id: H0 })))(init)
    }
    if (url.endsWith('/projects/g%2Fp')) {
      return (over.project ?? (() => json(200, { default_branch: 'main', empty_repo: false })))()
    }
    throw new Error(`unexpected ${url}`)
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

const posts = (fn: ReturnType<typeof stubWith>) =>
  fn.mock.calls.filter(([, i]) => i?.method === 'POST')
const postedActions = (fn: ReturnType<typeof stubWith>) =>
  JSON.parse(posts(fn)[0][1]!.body as string).actions as Record<string, unknown>[]
const filesCalls = (fn: ReturnType<typeof stubWith>) =>
  fn.mock.calls.filter(([u]) => String(u).includes('/repository/files/'))

const META_SHA = 'c'.repeat(40)
/** metadata.json を含む H0 と、それを書き換える目標 */
const metaPlan = (): CommitTreePlan => ({
  branch: 'main',
  baseCommitSha: H0,
  baseEntries: [{ path: META, mode: '100644', type: 'blob', sha: META_SHA }],
  entries: [{ path: META, mode: '100644', type: 'blob', content: '{"pushCount":2}' }],
  startedAt: 0,
})

describe('GitLabRemote.commitTree（観点表 T-C1〜C17）', () => {
  it('基準なし（空のリポジトリ）なのに読み直すとブランチがある → 送らずに raced（headMoved）。診断は head-moved だけ', async () => {
    const fn = stubWith({})
    const r = await remote().commitTree({
      branch: 'main',
      baseCommitSha: null,
      entries: [{ path: '.agasteer/notes/a.md', mode: '100644', type: 'blob', content: 'x' }],
      startedAt: 0,
    })
    expect(r).toEqual({ kind: 'failed', stage: 'ref', failure: { kind: 'headMoved' }, raced: true })
    expect(posts(fn)).toHaveLength(0)
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { reason: 'head-moved' }]])
  })

  it('metadata.json の action が無ければ、照合値を読まず last_commit_id も付けない', async () => {
    const fn = stubWith({})
    expect(await remote().commitTree(plan())).toMatchObject({ kind: 'ok' })
    expect(filesCalls(fn)).toHaveLength(0)
    for (const a of postedActions(fn)) expect(a).not.toHaveProperty('last_commit_id')
  })

  it('metadata.json が create のときは、照合値を読まず create に last_commit_id を付けない', async () => {
    const fn = stubWith({})
    const r = await remote().commitTree({
      ...plan([
        { path: '.agasteer/notes/a.md', mode: '100644', type: 'blob', sha: 'c'.repeat(40) },
        { path: META, mode: '100644', type: 'blob', content: '{"pushCount":1}' },
      ]),
    })
    expect(r).toMatchObject({ kind: 'ok' })
    expect(filesCalls(fn)).toHaveLength(0)
    const actions = postedActions(fn)
    expect(actions).toEqual([expect.objectContaining({ action: 'create', file_path: META })])
    expect(actions[0]).not.toHaveProperty('last_commit_id')
  })

  it.each([
    ['空文字', ''],
    ['null', null],
    ['数値', 123],
  ])(
    '照合値（last_commit_id）が%sなら malformed（httpStatus 200）で送らない。診断 other',
    async (_n, value) => {
      const fn = stubWith({ files: () => json(200, { last_commit_id: value }) })
      expect(await remote().commitTree(metaPlan())).toEqual({
        kind: 'failed',
        stage: 'commit',
        failure: { kind: 'malformed', httpStatus: 200 },
      })
      expect(posts(fn)).toHaveLength(0)
      expect(diag.fn.mock.calls).toEqual([['commit-failed', { httpStatus: 200, reason: 'other' }]])
    }
  )

  it('照合値の応答が JSON でない 200 なら malformed で送らない。診断 other', async () => {
    const fn = stubWith({ files: () => new Response('<html>ok</html>', { status: 200 }) })
    expect(await remote().commitTree(metaPlan())).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'malformed', httpStatus: 200 },
    })
    expect(posts(fn)).toHaveLength(0)
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { httpStatus: 200, reason: 'other' }]])
  })

  it.each([
    [500, { kind: 'http', httpStatus: 500 }],
    [404, { kind: 'http', httpStatus: 404 }],
    [
      429,
      {
        kind: 'http',
        httpStatus: 429,
        rateLimitInfo: { isRateLimited: true, remainingSeconds: 60 },
      },
    ],
  ])(
    '照合値の GET が %s なら送らず、読み直しもしない。診断 other（httpStatus つき）',
    async (status, failure) => {
      const fn = stubWith({ files: () => json(status, { message: 'x' }) })
      expect(await remote().commitTree(metaPlan())).toEqual({
        kind: 'failed',
        stage: 'commit',
        failure,
      })
      expect(posts(fn)).toHaveLength(0)
      expect(fn.mock.calls.some(([u]) => String(u).includes('/repository/branches/'))).toBe(false)
      expect(diag.fn.mock.calls).toEqual([
        ['commit-failed', { httpStatus: status, reason: 'other' }],
      ])
    }
  )

  it('照合値の GET が通信の例外なら、そのまま投げる（呼び出し側で E-1017）。診断 other（httpStatus なし）', async () => {
    const fn = stubWith({
      files: () => {
        throw new TypeError('Failed to fetch')
      },
    })
    await expect(remote().commitTree(metaPlan())).rejects.toThrow('Failed to fetch')
    expect(posts(fn)).toHaveLength(0)
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { reason: 'other' }]])
  })

  it('metadata.json の delete にも last_commit_id を付ける', async () => {
    const fn = stubWith({})
    const r = await remote().commitTree({ ...metaPlan(), entries: [] })
    expect(r).toMatchObject({ kind: 'ok' })
    expect(postedActions(fn)).toEqual([{ action: 'delete', file_path: META, last_commit_id: H0 }])
  })

  it('201 の id が空文字なら malformed（commit の段階）', async () => {
    stubWith({ post: () => json(201, { id: '', parent_ids: [H0] }) })
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'malformed', httpStatus: 201 },
    })
  })

  it.each([
    ['[]', []],
    ['[null]', [null]],
    ['[123]', [123]],
  ])('201 の parent_ids が %s なら parentSha null で、診断は parent-moved', async (_n, parents) => {
    stubWith({ post: () => json(201, { id: NEW, parent_ids: parents }) })
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'ok',
      commitSha: NEW,
      parentSha: null,
    })
    expect(diag.fn.mock.calls).toEqual([
      ['commit-failed', { httpStatus: 201, reason: 'parent-moved' }],
    ])
  })

  it.each([
    [
      '401（競合の文言つき）',
      401,
      json(401, { message: 'The file has changed since you started editing it' }),
    ],
    ['409（競合の文言つき）', 409, json(409, { message: 'A file with this name already exists' })],
    ['本文が空の 400', 400, new Response('', { status: 400 })],
  ])('%s は raced にせず commit の段階の失敗（診断 other）', async (_n, status, response) => {
    stubWith({ post: () => response })
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'http', httpStatus: status },
    })
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { httpStatus: status, reason: 'other' }]])
  })

  it('404 に protected branch の文言があっても保護ブランチ扱いにせず commit の段階（other）', async () => {
    stubWith({ post: () => json(404, { message: 'protected branch not found' }) })
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'http', httpStatus: 404 },
    })
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { httpStatus: 404, reason: 'other' }]])
  })

  it('POST の 403 insufficient_granular_scope は commit の段階で insufficientScope の印を付ける（診断 other）', async () => {
    stubWith({
      post: () =>
        json(403, {
          error: 'insufficient_granular_scope',
          error_description: 'requires [Repository: Write]',
        }),
    })
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'http', httpStatus: 403, insufficientScope: true },
    })
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { httpStatus: 403, reason: 'other' }]])
  })

  it.each([428, 430])('POST の %s はレート制限にしない（rateLimitInfo なし）', async (status) => {
    stubWith({ post: () => json(status, { message: 'x' }) })
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'http', httpStatus: status },
    })
  })

  it('POST の 429 だけがレート制限（約 60 秒）', async () => {
    stubWith({ post: () => new Response('Rate limit exceeded', { status: 429 }) })
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: {
        kind: 'http',
        httpStatus: 429,
        rateLimitInfo: { isRateLimited: true, remainingSeconds: 60 },
      },
    })
  })

  it('400 の本文に message が無く、error 欄に file-changed の文言があれば raced', async () => {
    stubWith({
      post: () => json(400, { error: 'The file has changed since you started editing it: x.md' }),
    })
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'http', httpStatus: 400 },
      raced: true,
    })
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', {
      httpStatus: 400,
      reason: 'file-changed',
    })
  })

  it('基準 H0 で差分が 0 件なら、空のコミットを作らず malformed（診断 self-check。通信しない）', async () => {
    const fn = stubWith({})
    const r = await remote().commitTree(
      plan([{ path: '.agasteer/notes/a.md', mode: '100644', type: 'blob', sha: 'c'.repeat(40) }])
    )
    expect(r).toEqual({ kind: 'failed', stage: 'commit', failure: { kind: 'malformed' } })
    expect(fn).not.toHaveBeenCalled()
    expect(diag.fn.mock.calls).toEqual([['commit-failed', { reason: 'self-check' }]])
  })

  it('照合値（/repository/files/）を読み直し（/repository/branches/）より前に取り、どちらの GET も cache: no-store', async () => {
    const fn = stubWith({})
    await remote().commitTree(metaPlan())
    const gets = fn.mock.calls.filter(([, i]) => i?.method !== 'POST')
    expect(gets.map(([u]) => String(u).replace(/^.*\/repository\//, ''))).toEqual([
      `files/${encodeURIComponent(META)}?ref=${H0}`,
      'branches/main',
    ])
    for (const [, init] of gets) expect(init?.cache).toBe('no-store')
  })

  it('基準なし・baseEntries なしで、.gitkeep（SHA）と新しいリーフ（内容）を目標にすると、読み直しが空（ブランチ 404 → empty_repo）なら送る', async () => {
    const fn = stubWith({
      branch: () => json(404, { message: '404 Branch Not Found' }),
      project: () => json(200, { default_branch: 'main', empty_repo: true }),
      post: () => json(201, { id: NEW, parent_ids: [] }),
    })
    const r = await remote().commitTree({
      branch: 'main',
      baseCommitSha: null,
      entries: [
        {
          path: '.gitkeep',
          mode: '100644',
          type: 'blob',
          sha: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
        },
        { path: '.agasteer/notes/n/a.md', mode: '100644', type: 'blob', content: 'hello' },
      ],
      startedAt: 0,
    })
    expect(r).toEqual({ kind: 'ok', commitSha: NEW, parentSha: null })
    expect(postedActions(fn).map((a) => `${a.action} ${a.file_path}`)).toEqual([
      'create .agasteer/notes/n/a.md',
      'create .gitkeep',
    ])
    expect(diag.fn).not.toHaveBeenCalled()
  })

  it.each([
    ['502', () => json(502, { message: '502 Bad Gateway' })],
    ['500', () => json(500, { message: '500 Internal Server Error' })],
    [
      '400（その他）',
      () => json(400, { message: '13:writing tree writing tree: exit status 128.' }),
    ],
  ])('POST が %s でも送り直さない（POST はちょうど 1 回）', async (_n, post) => {
    const fn = stubWith({ post })
    expect(await remote().commitTree(plan())).toMatchObject({ kind: 'failed', stage: 'commit' })
    expect(posts(fn)).toHaveLength(1)
  })
})
