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
    const r = await remote().readTree('c1', { purpose: 'pull' })
    expect(r).toMatchObject({ kind: 'ready', entries: tree.tree })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toContain('/git/trees/c1')
  })

  it('direct: 404 のとき、コミットの tree が空 tree なら empty', async () => {
    queue.push(json({}, { status: 404 }), json({ tree: { sha: EMPTY_TREE_SHA } }))
    expect(await remote().readTree('c1', { purpose: 'pull' })).toEqual({ kind: 'empty' })
  })

  it('direct: 404 で空 tree でもなければ treeMissing', async () => {
    queue.push(json({}, { status: 404 }), json({ tree: { sha: 'x' } }))
    expect(await remote().readTree('c1', { purpose: 'pull' })).toEqual({
      kind: 'failed',
      stage: 'tree',
      failure: { kind: 'treeMissing', httpStatus: 404 },
    })
  })

  it('via-commit: コミット → tree の順に読み、purpose: push では空 tree を読まない', async () => {
    queue.push(json({ tree: { sha: EMPTY_TREE_SHA } }))
    const r = await remote().readTree('c1', { purpose: 'push' })
    expect(r).toEqual({ kind: 'empty' })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toContain('/git/commits/c1')
  })

  it('via-commit: 同じインスタンスで初期化した直後のコミットは、コミットを読まずに tree を読む', async () => {
    queue.push(json({ commit: { sha: 'c1', tree: { sha: 'T' } } }), json(tree))
    const r = remote()
    await r.initEmptyRepo()
    calls.length = 0
    await r.readTree('c1', { purpose: 'push' })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toContain('/git/trees/T')
  })

  it.each(['pull', 'compare'] as const)(
    '初期コミットの tree SHA は push の readTree だけが使う（%s は使わない）',
    async (purpose) => {
      queue.push(json({ commit: { sha: 'c1', tree: { sha: 'T' } } }), json(tree), json(tree))
      const r = remote()
      await r.initEmptyRepo()
      calls.length = 0
      await r.readTree('c1', { purpose })
      expect(calls.map((c) => c.url).join('\n')).not.toContain('/git/trees/T')
      expect(calls[0].url).toContain(purpose === 'pull' ? '/git/trees/c1' : '/git/commits/c1')
    }
  )

  it('truncated は truncated 失敗', async () => {
    queue.push(json({ truncated: true, tree: [] }))
    expect(await remote().readTree('c1', { purpose: 'pull' })).toEqual({
      kind: 'failed',
      stage: 'tree',
      failure: { kind: 'truncated' },
    })
  })

  it('tree が応答に無ければ entries は null', async () => {
    queue.push(json({ truncated: false }))
    expect(await remote().readTree('c1', { purpose: 'pull' })).toMatchObject({
      kind: 'ready',
      entries: null,
    })
  })

  it('via-commit: コミットの失敗は stage: commit', async () => {
    queue.push(json({}, { status: 500 }))
    expect(await remote().readTree('c1', { purpose: 'compare' })).toEqual({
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
    expect(r).toEqual({ kind: 'ok', commitSha: 'C', parentSha: 'base' })
    expect(stages).toEqual(['upload', 'commit', 'finalize'])
    expect(JSON.parse(calls[1].body!).parents).toEqual(['base'])
    expect(JSON.parse(calls[2].body!)).toEqual({ sha: 'C' })
  })

  it('空リポジトリの最初のコミットは親なし', async () => {
    queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({}))
    await remote().commitTree({ ...plan, baseCommitSha: null })
    expect(JSON.parse(calls[1].body!).parents).toEqual([])
  })

  it('結果の parentSha は、渡した baseCommitSha と一致する（空リポジトリは null）', async () => {
    queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({}))
    expect(await remote().commitTree({ ...plan, baseCommitSha: 'b1' })).toMatchObject({
      parentSha: 'b1',
    })
    queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({}))
    expect(await remote().commitTree({ ...plan, baseCommitSha: null })).toMatchObject({
      parentSha: null,
    })
  })

  it.each(['Update is not a fast forward', 'Reference cannot be updated', 'Something else'])(
    'ref の更新が 422（%s）なら、本文の文言を問わず raced（#422）',
    async (message) => {
      queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({ message }, { status: 422 }))
      expect(await remote().commitTree(plan)).toEqual({
        kind: 'failed',
        stage: 'ref',
        failure: { kind: 'http', httpStatus: 422 },
        raced: true,
      })
    }
  )

  it('ref の更新が 422 以外の失敗なら raced にしない', async () => {
    queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({}, { status: 409 }))
    const r = await remote().commitTree(plan)
    expect(r).toEqual({
      kind: 'failed',
      stage: 'ref',
      failure: { kind: 'http', httpStatus: 409 },
    })
  })

  it('commit の失敗は stage: commit（ref には進まない）', async () => {
    queue.push(json({ sha: 'T' }), json({}, { status: 500 }))
    const r = await remote().commitTree(plan)
    expect(r).toMatchObject({ kind: 'failed', stage: 'commit' })
    expect(calls).toHaveLength(2)
  })

  describe('POST /git/trees の本文（#426）', () => {
    const baseEntries = [
      { path: 'keep', mode: '100644', type: 'blob', sha: 'k1' },
      { path: 'gone', mode: '100644', type: 'blob', sha: 'g1' },
    ]
    const target = [
      { path: 'keep', mode: '100644', type: 'blob', sha: 'k1' },
      { path: 'a', mode: '100644', type: 'blob', content: 'x' },
    ]
    const baseTree = { truncated: false, tree: baseEntries }

    it('同じインスタンスの push の readTree で読んだコミットが親なら、base_tree ＋差分で送る', async () => {
      queue.push(json({ tree: { sha: 'BT' } }), json(baseTree))
      const r = remote()
      await r.readTree('base', { purpose: 'push' })
      calls.length = 0
      queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({}))
      await r.commitTree({ ...plan, baseEntries, entries: target })
      expect(JSON.parse(calls[0].body!)).toEqual({
        base_tree: 'BT',
        tree: [
          { path: 'a', mode: '100644', type: 'blob', content: 'x' },
          { path: 'gone', mode: '100644', type: 'blob', sha: null },
        ],
      })
    })

    it('初期化直後のコミット（tree SHA を初期化の応答から知っている）でも base_tree を使う', async () => {
      queue.push(json({ commit: { sha: 'base', tree: { sha: 'IT' } } }), json(baseTree))
      const r = remote()
      await r.initEmptyRepo()
      await r.readTree('base', { purpose: 'push' })
      calls.length = 0
      queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({}))
      await r.commitTree({ ...plan, baseEntries, entries: target })
      expect(JSON.parse(calls[0].body!).base_tree).toBe('IT')
    })

    it('push の readTree を通っていない・別のコミットが親・compare で読んだだけ、なら従来の全エントリ', async () => {
      // readTree なし
      queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({}))
      await remote().commitTree({ ...plan, baseEntries, entries: target })
      expect(JSON.parse(calls[0].body!)).toEqual({ tree: target })

      // 別のコミットを読んだ
      const r1 = remote()
      queue.push(json({ tree: { sha: 'BT' } }), json(baseTree))
      await r1.readTree('other', { purpose: 'push' })
      calls.length = 0
      queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({}))
      await r1.commitTree({ ...plan, baseEntries, entries: target })
      expect(JSON.parse(calls[0].body!)).toEqual({ tree: target })

      // compare で読んだ
      const r2 = remote()
      queue.push(json({ tree: { sha: 'BT' } }), json(baseTree))
      await r2.readTree('base', { purpose: 'compare' })
      calls.length = 0
      queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({}))
      await r2.commitTree({ ...plan, baseEntries, entries: target })
      expect(JSON.parse(calls[0].body!)).toEqual({ tree: target })
    })

    it('tree の読み取りが失敗したコミットは覚えない（全エントリ）', async () => {
      const r = remote()
      queue.push(json({ tree: { sha: 'BT' } }), json({}, { status: 500 }))
      await r.readTree('base', { purpose: 'push' })
      calls.length = 0
      queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({}))
      await r.commitTree({ ...plan, baseEntries, entries: target })
      expect(JSON.parse(calls[0].body!)).toEqual({ tree: target })
    })

    it('呼び出し側の plan.baseEntries は使わず、base_tree と同じ読み取りの一覧で差分を作る', async () => {
      queue.push(json({ tree: { sha: 'BT' } }), json(baseTree))
      const r = remote()
      await r.readTree('base', { purpose: 'push' })
      calls.length = 0
      queue.push(json({ sha: 'T' }), json({ sha: 'C' }), json({}))
      // 食い違う一覧（gone が無い・別のファイルがある）を渡しても、削除は readTree で読んだ一覧から求める
      await r.commitTree({
        ...plan,
        baseEntries: [{ path: 'other', mode: '100644', type: 'blob', sha: 'o1' }],
        entries: target,
      })
      expect(JSON.parse(calls[0].body!)).toEqual({
        base_tree: 'BT',
        tree: [
          { path: 'a', mode: '100644', type: 'blob', content: 'x' },
          { path: 'gone', mode: '100644', type: 'blob', sha: null },
        ],
      })
    })

    it('差分の本文が 422 なら、送り直しは全エントリ（base_tree なし）の本文で 1 回', async () => {
      const r = remote()
      queue.push(json({ tree: { sha: 'BT' } }), json(baseTree))
      await r.readTree('base', { purpose: 'push' })
      calls.length = 0
      queue.push(
        json({ message: 'x' }, { status: 422 }),
        json({ sha: 'T' }),
        json({ sha: 'C' }),
        json({})
      )
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      await r.commitTree({ ...plan, baseEntries, entries: target })
      expect(calls[0].url).toContain('/git/trees')
      expect(calls[1].url).toContain('/git/trees')
      expect(JSON.parse(calls[0].body!).base_tree).toBe('BT')
      expect(JSON.parse(calls[1].body!)).toEqual({ tree: target })
      expect(calls).toHaveLength(4)
    })

    it('全エントリで送っていたときの 422 の送り直しは、従来どおり同じ本文', async () => {
      queue.push(
        json({ message: 'x' }, { status: 422 }),
        json({ sha: 'T' }),
        json({ sha: 'C' }),
        json({})
      )
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      await remote().commitTree({ ...plan, entries: target })
      expect(calls[1].body).toBe(calls[0].body)
      expect(JSON.parse(calls[1].body!)).toEqual({ tree: target })
    })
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

const RATE = { status: 403, headers: { 'X-RateLimit-Remaining': '0' } }

describe('分岐の固定（#377）', () => {
  it('via-commit: commit 応答に tree.sha が無ければ malformed（commit 段階）', async () => {
    queue.push(json({ tree: {} }))
    expect(await remote().readTree('c1', { purpose: 'push' })).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'malformed', httpStatus: 200 },
    })
    expect(calls).toHaveLength(1)
  })

  it('direct: tree 取得が 403 レート制限なら tree 段階の制限失敗（コミットは読まない）', async () => {
    queue.push(json({}, RATE))
    const r = await remote().readTree('c1', { purpose: 'pull' })
    expect(r).toMatchObject({ kind: 'failed', stage: 'tree' })
    if (r.kind === 'failed') expect(isRateLimitedFailure(r.failure)).toBe(true)
    expect(calls).toHaveLength(1)
  })

  it('direct: 404 のあとのコミット取得が 403 レート制限なら commit 段階の制限失敗', async () => {
    queue.push(json({}, { status: 404 }), json({}, RATE))
    const r = await remote().readTree('c1', { purpose: 'pull' })
    expect(r).toMatchObject({ kind: 'failed', stage: 'commit' })
    if (r.kind === 'failed') expect(isRateLimitedFailure(r.failure)).toBe(true)
  })

  it('direct: 404 のあとのコミット取得が !ok なら commit 段階の http 失敗', async () => {
    queue.push(json({}, { status: 409 }), json({}, { status: 500 }))
    expect(await remote().readTree('c1', { purpose: 'pull' })).toEqual({
      kind: 'failed',
      stage: 'commit',
      failure: { kind: 'http', httpStatus: 500 },
    })
  })

  it('via-commit: purpose compare は空 tree も読みに行く', async () => {
    queue.push(json({ tree: { sha: EMPTY_TREE_SHA } }), json({ truncated: false, tree: [] }))
    const r = await remote().readTree('c1', { purpose: 'compare' })
    expect(r).toMatchObject({ kind: 'ready', entries: [] })
    expect(calls[1].url).toContain(`/git/trees/${EMPTY_TREE_SHA}`)
  })

  it('getRepoInfo: 既定ブランチ（無ければ main）と、失敗', async () => {
    queue.push(json({ default_branch: 'dev' }), json({}), json({}, { status: 404 }))
    expect(await remote().getRepoInfo()).toEqual({ kind: 'ok', branch: 'dev' })
    expect(await remote().getRepoInfo()).toEqual({ kind: 'ok', branch: 'main' })
    expect(await remote().getRepoInfo()).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  it('initEmptyRepo: 初期コミットと tree の SHA / 失敗', async () => {
    queue.push(json({ commit: { sha: 'c0', tree: { sha: 't0' } } }), json({}, { status: 500 }))
    expect(await remote().initEmptyRepo()).toEqual({ kind: 'ok', commitSha: 'c0' })
    expect(calls[0].method).toBe('PUT')
    expect(await remote().initEmptyRepo()).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 500 },
    })
  })

  it('readFileAtCommit: 本文 / 失敗', async () => {
    queue.push(new Response('body'), json({}, { status: 404 }))
    expect(await remote().readFileAtCommit('c', { path: 'p.md', sha: 's' })).toEqual({
      kind: 'ok',
      text: 'body',
    })
    expect(calls[0].url).toContain('ref=c')
    expect(await remote().readFileAtCommit('c', { path: 'p.md', sha: 's' })).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  it('readFileAtHead: content が無ければ malformed / 本文を復号 / 失敗', async () => {
    queue.push(json({}), json({ content: b64('{"a":1}') }), json({}, { status: 404 }))
    expect(await remote().readFileAtHead('m.json')).toEqual({
      kind: 'failed',
      failure: { kind: 'malformed', httpStatus: 200 },
    })
    expect(await remote().readFileAtHead('m.json')).toEqual({ kind: 'ok', text: '{"a":1}' })
    expect(await remote().readFileAtHead('m.json')).toMatchObject({ kind: 'failed' })
  })

  it('getFileSha / putFile（旧実装用）', async () => {
    queue.push(json({ sha: 'fs' }), json({}, { status: 404 }), new Error('net'))
    expect(await remote().getFileSha('p')).toBe('fs')
    expect(await remote().getFileSha('p')).toBeNull()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await remote().getFileSha('p')).toBeNull()
    queue.push(json({}), json({}, { status: 500 }), new Error('net'))
    expect(await remote().putFile('p', '{}')).toBe(true)
    expect(await remote().putFile('p', '{}')).toBe(false)
    expect(await remote().putFile('p', '{}')).toBe(false)
  })

  it('readBlob: 403 でもレート制限でなければ rateLimitInfo は付かない', async () => {
    queue.push(json({}, { status: 403 }))
    expect(await remote().readBlob('s')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 403 },
    })
  })

  describe('commitTree の失敗', () => {
    const plan = { branch: 'main', baseCommitSha: 'b', entries: [], startedAt: Date.now() }

    it('tree 段階: 500 と 403 レート制限', async () => {
      queue.push(json({}, { status: 500 }))
      expect(await remote().commitTree(plan)).toEqual({
        kind: 'failed',
        stage: 'tree',
        failure: { kind: 'http', httpStatus: 500 },
      })
      queue.push(json({}, RATE))
      const r = await remote().commitTree(plan)
      expect(r).toMatchObject({ kind: 'failed', stage: 'tree' })
      if (r.kind === 'failed') expect(isRateLimitedFailure(r.failure)).toBe(true)
    })

    it('commit 段階: 403 レート制限', async () => {
      queue.push(json({ sha: 'T' }), json({}, RATE))
      const r = await remote().commitTree(plan)
      expect(r).toMatchObject({ kind: 'failed', stage: 'commit' })
      if (r.kind === 'failed') expect(isRateLimitedFailure(r.failure)).toBe(true)
    })

    it('ref 更新が 422 で本文が JSON でなくても raced（#422）', async () => {
      queue.push(json({ sha: 'T' }), json({ sha: 'C' }), new Response('not json', { status: 422 }))
      const r = await remote().commitTree(plan)
      expect(r).toEqual({
        kind: 'failed',
        stage: 'ref',
        failure: { kind: 'http', httpStatus: 422 },
        raced: true,
      })
    })
  })
})
