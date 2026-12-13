/**
 * `GitLabRemote.commitTree` の応答の読み方（#381 / #360 PR 9）。偽リモートでは作りにくい応答の形
 * （本文の `message` が配列・オブジェクト・壊れた JSON、成功応答の `id` の欠け）を、fetch のスタブで固定する。
 * 通しの流れ（読み直し・`last_commit_id`・E コード）は `fake-remote/push-parity.test.ts`。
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

/** ブランチの読み直し → （metadata の照合）→ POST の順に応答を返すスタブ */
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

  it('成功応答に id が無い・JSON でない → malformed（commit の段階）', async () => {
    stub(() => json(201, { parent_ids: [H0] }))
    expect(await remote().commitTree(plan())).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'malformed', httpStatus: 201 },
    })
    stub(() => new Response('not json', { status: 201 }))
    expect(await remote().commitTree(plan())).toMatchObject({
      kind: 'failed',
      failure: { kind: 'malformed' },
    })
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
      failure: { kind: 'http', httpStatus: 403 },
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
    expect(r).toEqual({ kind: 'failed', stage: 'commit', failure: { kind: 'malformed' } })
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
  })
})
