/**
 * GithubRemote（#377）: 応答の正規化の単体テスト
 *
 * 通信の順序・ヘッダ・本文は通信ゴールデンと特性化テストが守る。ここでは、GitHub の応答が
 * `SyncRemote` の共通の型（成功・空・失敗の種類）にどう正規化されるかを固定する。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GithubRemote, EMPTY_TREE_SHA } from './github-remote'
import { isRateLimitedFailure } from './types'

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, ...init })
const b64 = (s: string) => btoa(s)

let calls: { url: string; method: string; body?: string }[]
let queue: Array<Response | Error>

beforeEach(() => {
  calls = []
  queue = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body as string | undefined })
      const next = queue.shift()
      if (!next) throw new Error(`unexpected request: ${url}`)
      if (next instanceof Error) throw next
      return next
    })
  )
})
afterEach(() => vi.unstubAllGlobals())

const remote = () => new GithubRemote({ repoName: 'o/r', token: 't' })

describe('getHead', () => {
  it('ref が 404 / 409 なら empty（空リポジトリ）', async () => {
    queue.push(json({}, { status: 404 }), json({}, { status: 409 }))
    expect(await remote().getHead('main')).toEqual({ kind: 'empty' })
    expect(await remote().getHead('main')).toEqual({ kind: 'empty' })
  })

  it('object.sha をコミット SHA として返す', async () => {
    queue.push(json({ object: { sha: 'abc' } }))
    expect(await remote().getHead('main')).toEqual({ kind: 'ok', commitSha: 'abc' })
  })

  it('sha が取り出せなければ malformed', async () => {
    queue.push(json({ object: {} }))
    expect(await remote().getHead('main')).toEqual({
      kind: 'failed',
      failure: { kind: 'malformed' },
    })
  })

  it('403 + remaining 0 はレート制限の情報つきの http 失敗', async () => {
    queue.push(json({}, { status: 403, headers: { 'X-RateLimit-Remaining': '0' } }))
    const r = await remote().getHead('main')
    expect(r.kind).toBe('failed')
    if (r.kind === 'failed') {
      expect(r.failure.kind).toBe('http')
      expect(isRateLimitedFailure(r.failure)).toBe(true)
    }
  })

  it('権限エラーの 403（制限ではない）は rateLimitInfo が付かない', async () => {
    queue.push(json({}, { status: 403 }))
    const r = await remote().getHead('main')
    expect(r).toEqual({ kind: 'failed', failure: { kind: 'http', httpStatus: 403 } })
  })
})

describe('readTree', () => {
  const tree = { truncated: false, tree: [{ path: 'a', mode: '100644', type: 'blob', sha: 's' }] }

  it('direct: コミット SHA で tree を直接読む（コミットは読まない）', async () => {
    queue.push(json(tree))
    const r = await remote().readTree('c1', { route: 'direct' })
    expect(r).toMatchObject({ kind: 'ready', entries: tree.tree })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toContain('/git/trees/c1')
  })

  it('direct: 404 のとき、コミットの tree が空 tree なら empty', async () => {
    queue.push(json({}, { status: 404 }), json({ tree: { sha: EMPTY_TREE_SHA } }))
    expect(await remote().readTree('c1', { route: 'direct' })).toEqual({ kind: 'empty' })
  })

  it('direct: 404 で空 tree でもなければ treeMissing', async () => {
    queue.push(json({}, { status: 404 }), json({ tree: { sha: 'x' } }))
    expect(await remote().readTree('c1', { route: 'direct' })).toEqual({
      kind: 'failed',
      stage: 'tree',
      failure: { kind: 'treeMissing', httpStatus: 404 },
    })
  })

  it('via-commit: コミット → tree の順に読み、emptyTree: skip では空 tree を読まない', async () => {
    queue.push(json({ tree: { sha: EMPTY_TREE_SHA } }))
    const r = await remote().readTree('c1', { route: 'via-commit', emptyTree: 'skip' })
    expect(r).toEqual({ kind: 'empty' })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toContain('/git/commits/c1')
  })

  it('via-commit: knownTreeSha があればコミットを読まない', async () => {
    queue.push(json(tree))
    await remote().readTree('c1', { route: 'via-commit', emptyTree: 'skip', knownTreeSha: 'T' })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toContain('/git/trees/T')
  })

  it('truncated は truncated 失敗', async () => {
    queue.push(json({ truncated: true, tree: [] }))
    expect(await remote().readTree('c1', { route: 'direct' })).toEqual({
      kind: 'failed',
      stage: 'tree',
      failure: { kind: 'truncated' },
    })
  })

  it('tree が応答に無ければ entries は null', async () => {
    queue.push(json({ truncated: false }))
    expect(await remote().readTree('c1', { route: 'direct' })).toMatchObject({
      kind: 'ready',
      entries: null,
    })
  })

  it('via-commit: コミットの失敗は stage: commit', async () => {
    queue.push(json({}, { status: 500 }))
    expect(await remote().readTree('c1', { route: 'via-commit' })).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'http', httpStatus: 500 },
    })
  })
})

describe('readBlob', () => {
  it('元のバイト列を返す', async () => {
    queue.push(json({ content: b64('hié') }))
    const r = await remote().readBlob('s')
    expect(r.kind).toBe('ok')
    if (r.kind === 'ok') expect(Array.from(r.bytes)).toEqual([104, 105, 0xe9])
  })

  it('本文が壊れていれば malformed', async () => {
    queue.push(json({}))
    expect(await remote().readBlob('s')).toEqual({
      kind: 'failed',
      failure: { kind: 'malformed', httpStatus: 200 },
    })
  })
})

describe('commitTree', () => {
  const plan = {
    branch: 'main',
    baseCommitSha: 'base',
    entries: [{ path: 'a', mode: '100644', type: 'blob', content: 'x' }],
    startedAt: Date.now(),
  }

  it('tree → commit → ref の順に進み、段階を通知する', async () => {
    queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({}))
    const stages: string[] = []
    const r = await remote().commitTree({ ...plan, onStage: (s) => stages.push(s) })
    expect(r).toEqual({ kind: 'ok', commitSha: 'C' })
    expect(stages).toEqual(['upload', 'commit', 'finalize'])
    expect(JSON.parse(calls[1].body!).parents).toEqual(['base'])
    expect(JSON.parse(calls[2].body!)).toEqual({ sha: 'C' })
  })

  it('空リポジトリの最初のコミットは親なし', async () => {
    queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({}))
    await remote().commitTree({ ...plan, baseCommitSha: null })
    expect(JSON.parse(calls[1].body!).parents).toEqual([])
  })

  it('ref の更新が 422 + fast forward でないなら raced', async () => {
    queue.push(
      json({ sha: 'T' }),
      json({ sha: 'C' }),
      json({ message: 'Update is not a fast forward' }, { status: 422 })
    )
    expect(await remote().commitTree(plan)).toEqual({
      kind: 'failed',
      stage: 'ref',
      failure: { kind: 'http', httpStatus: 422 },
      raced: true,
    })
  })

  it('422 でも別の理由なら raced にしない', async () => {
    queue.push(
      json({ sha: 'T' }),
      json({ sha: 'C' }),
      json({ message: 'Reference does not exist' }, { status: 422 })
    )
    const r = await remote().commitTree(plan)
    expect(r).toEqual({
      kind: 'failed',
      stage: 'ref',
      failure: { kind: 'http', httpStatus: 422 },
    })
  })

  it('commit の失敗は stage: commit（ref には進まない）', async () => {
    queue.push(json({ sha: 'T' }), json({}, { status: 500 }))
    const r = await remote().commitTree(plan)
    expect(r).toMatchObject({ kind: 'failed', stage: 'commit' })
    expect(calls).toHaveLength(2)
  })
})

describe('その他', () => {
  it('verifyHead: 読み直した先端と HTTP ステータス', async () => {
    queue.push(json({ object: { sha: 'z' } }), json({}, { status: 500 }))
    expect(await remote().verifyHead('main')).toEqual({ httpStatus: 200, refSha: 'z' })
    expect(await remote().verifyHead('main')).toEqual({ httpStatus: 500, refSha: null })
  })

  it('getCommitInfo: 親 SHA と日時', async () => {
    queue.push(json({ parents: [{ sha: 'p' }], committer: { date: '2026-01-01T00:00:00Z' } }))
    expect(await remote().getCommitInfo('c')).toEqual({
      kind: 'ok',
      parentSha: 'p',
      committedAt: '2026-01-01T00:00:00Z',
    })
  })

  it('checkConnection: user の失敗と repo の失敗を段階で区別する', async () => {
    queue.push(json({}, { status: 401 }))
    expect(await remote().checkConnection()).toMatchObject({ kind: 'failed', stage: 'user' })
    queue.push(json({ login: 'me' }), json({}, { status: 404 }))
    expect(await remote().checkConnection()).toMatchObject({ kind: 'failed', stage: 'repo' })
    queue.push(json({ login: 'me' }), json({ id: 1 }))
    expect(await remote().checkConnection()).toEqual({ kind: 'ok' })
  })
})
