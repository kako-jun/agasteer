/**
 * 偽リモート自体の正しさ（#374）。モデル層 `FakeRemote` と `GitHubWire` を、実物の git と、
 * アプリ本体が読む応答の形に対して確かめる。シナリオ（`sync-golden.test.ts`）は、この上に載る。
 */
import { describe, expect, it } from 'vitest'
import { calculateGitBlobSha } from '../../github/sha'
import { parseRateLimitResponse } from '../../github/rate-limit'
import { EMPTY_TREE_SHA, FakeRemote, RemoteError, gitBlobSha } from './fake-remote'
import { UnhandledRouteError, createGitHubWire } from './github-wire'

const T0 = Date.UTC(2026, 0, 1)
const API = 'https://api.github.com/repos/owner/repo'
const AUTH = { Authorization: 'Bearer tok' }

function setup(options: { treeEntryLimit?: number } = {}) {
  const remote = new FakeRemote({ now: () => T0, tokens: ['tok'], ...options })
  const wire = createGitHubWire({ remote, repo: 'owner/repo', deviceByToken: { tok: 'D' } })
  const get = (path: string, headers: Record<string, string> = {}) =>
    wire.fetch(`${API}${path}`, { headers: { ...AUTH, ...headers } })
  const send = (method: string, path: string, body: unknown) =>
    wire.fetch(`${API}${path}`, {
      method,
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  return { remote, wire, get, send }
}

describe('FakeRemote: SHA は実物の git と同じ方式', () => {
  it('blob の SHA は、アプリが手元で計算する calculateGitBlobSha と一致する', async () => {
    for (const text of ['', 'hello\n', '日本語\n']) {
      expect(gitBlobSha(new TextEncoder().encode(text))).toBe(await calculateGitBlobSha(text))
    }
    expect(gitBlobSha(new Uint8Array())).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
  })

  it('tree・commit の SHA は git が出す値と一致する（ネストした tree・ディレクトリの並び順を含む）', () => {
    const remote = new FakeRemote({ now: () => T0 })
    // `git write-tree` / `git commit-tree` で作った同じ内容の値
    const tree = remote.createTree([
      { path: 'a.txt', mode: '100644', type: 'blob', content: 'hello\n' },
      { path: 'sub/b.txt', mode: '100644', type: 'blob', content: 'world\n' },
      { path: 'sub/.gitkeep', mode: '100644', type: 'blob', content: '' },
    ])
    expect(tree).toBe('a59618221da345c809403dbbe59dba288f11ca0c')
    const who = { name: 'agasteer', email: 'agasteer@users.noreply.github.com' }
    const commit = remote.createCommit({
      message: 'Agasteer pushed notes\n',
      tree,
      parents: [],
      author: who,
      committer: who,
    })
    expect(commit.sha).toBe('e65275159e3f84960d359c6eb649521dd3a736f3')
    expect(remote.createTree([])).toBe(EMPTY_TREE_SHA)
  })
})

describe('FakeRemote: 操作', () => {
  it('空リポジトリは getRef が empty_repository、最初のコミットで空でなくなる', () => {
    const remote = new FakeRemote({ now: () => T0 })
    expect(() => remote.getRef('main')).toThrowError(RemoteError)
    remote.putFile('.gitkeep', new Uint8Array(), 'Initialize repository')
    expect(remote.isEmpty()).toBe(false)
    expect(remote.getRef('main')).toBe(remote.headOf())
  })

  it('force なしの ref 更新は fast-forward のときだけ通る', () => {
    const remote = new FakeRemote({ now: () => T0 })
    const [c1, c2] = remote.seed([{ 'a.md': '1' }, { 'a.md': '2' }])
    const side = remote.createCommit({
      message: 'side',
      tree: remote.createTree([{ path: 'a.md', mode: '100644', type: 'blob', content: 'x' }]),
      parents: [c1],
    })
    expect(() => remote.updateRef('main', side.sha, false)).toThrowError(/not a fast forward/)
    remote.updateRef('main', side.sha, true)
    expect(remote.headOf()).toBe(side.sha)
    // c2 はブランチから外れるが、オブジェクトは残る
    expect(remote.history()).toEqual([side.sha, c1])
    expect(remote.hasCommit(c2)).toBe(true)
  })

  it('存在しない blob を指す tree は 422 相当で拒む', () => {
    const remote = new FakeRemote({ now: () => T0 })
    expect(() =>
      remote.createTree([{ path: 'a', mode: '100644', type: 'blob', sha: 'f'.repeat(40) }])
    ).toThrowError(RemoteError)
  })

  it('tree の再帰一覧は git の並び順で、上限を超えると truncated', () => {
    const remote = new FakeRemote({ now: () => T0, treeEntryLimit: 3 })
    remote.seed([{ 'a.md': '1', 'a/b.md': '2', 'a.txt': '3', 'z.md': '4' }])
    const { entries, truncated } = remote.listTree(remote.resolveTreeish(remote.headOf()!))
    // git の並び順: ディレクトリ `a` は `a/` として比べるので、'.'(0x2e) < '/'(0x2f) により a.md, a.txt, a の順
    expect(entries.map((e) => e.path)).toEqual(['a.md', 'a.txt', 'a'])
    expect(truncated).toBe(true)
  })

  it('refReadLag: ref 更新の後、n 回の getRef が更新前の値を返す（head は実際の値）', () => {
    const remote = new FakeRemote({ now: () => T0 })
    const [c1] = remote.seed([{ 'a.md': '1' }])
    remote.refReadLag(2)
    const c2 = remote.seed([{ 'a.md': '2' }])[0]
    expect(remote.getRef('main')).toBe(c1)
    expect(remote.getRef('main')).toBe(c1)
    expect(remote.getRef('main')).toBe(c2)
    expect(remote.headOf()).toBe(c2)
  })
})

describe('GitHubWire: 応答の形（アプリ本体が読むもの）', () => {
  it('GET repo・ref・commit・tree・blob・contents', async () => {
    const { remote, get } = setup()
    const [sha] = remote.seed([{ '.agasteer/notes/a.md': 'hello\n' }])
    expect((await (await get('')).json()).default_branch).toBe('main')
    expect(await (await get('/git/ref/heads/main')).json()).toEqual({
      ref: 'refs/heads/main',
      object: { sha, type: 'commit' },
    })
    const commit = await (await get(`/git/commits/${sha}`)).json()
    expect(commit.tree.sha).toBe(remote.getCommit(sha).tree)
    expect(commit.parents).toEqual([])
    // tree は commit SHA でも tree SHA でも引ける。中間の tree も含む
    const tree = await (await get(`/git/trees/${sha}?recursive=1`)).json()
    expect(tree.truncated).toBe(false)
    expect(tree.tree.map((e: { path: string; type: string }) => [e.path, e.type])).toEqual([
      ['.agasteer', 'tree'],
      ['.agasteer/notes', 'tree'],
      ['.agasteer/notes/a.md', 'blob'],
    ])
    const blobSha = tree.tree[2].sha
    const blob = await (await get(`/git/blobs/${blobSha}`)).json()
    expect(blob.encoding).toBe('base64')
    expect(Buffer.from(blob.content, 'base64').toString()).toBe('hello\n')
    // raw の Accept なら本文そのもの、無ければ JSON
    const raw = await get(`/contents/.agasteer/notes/a.md?t=1&ref=${sha}`, {
      Accept: 'application/vnd.github.raw',
    })
    expect(await raw.text()).toBe('hello\n')
    const meta = await (await get('/contents/.agasteer/notes/a.md')).json()
    expect(meta.sha).toBe(blobSha)
  })

  it('blob の base64 は 60 文字ごとに改行する（アプリは改行を除いて読む）', async () => {
    const { remote, get } = setup()
    const [sha] = remote.seed([{ 'big.md': 'x'.repeat(200) }])
    const treeSha = remote.getCommit(sha).tree
    const entry = remote.listTree(treeSha).entries[0]
    const blob = await (await get(`/git/blobs/${entry.sha}`)).json()
    const lines = (blob.content as string).split('\n')
    expect(lines[0].length).toBe(60)
    expect(blob.content.endsWith('\n')).toBe(true)
  })

  it('空リポジトリ: ref は 409、Contents の PUT で最初のコミットができる', async () => {
    const { remote, get, send } = setup()
    expect((await get('/git/ref/heads/main')).status).toBe(409)
    const res = await send('PUT', '/contents/.gitkeep', {
      message: 'Initialize repository',
      content: '',
    })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.commit.sha).toBe(remote.headOf())
    expect(body.commit.tree.sha).toBe(remote.getCommit(body.commit.sha).tree)
    expect((await get('/git/ref/heads/main')).status).toBe(200)
  })

  it('空 tree の取得は 404（アプリの空 tree 判定が前提にする挙動）', async () => {
    const { remote, get } = setup()
    remote.seed([{ 'a.md': '1' }])
    const empty = remote.createCommit({ message: 'empty', tree: EMPTY_TREE_SHA, parents: [] })
    expect((await get(`/git/trees/${empty.sha}?recursive=1`)).status).toBe(404)
    expect((await (await get(`/git/commits/${empty.sha}`)).json()).tree.sha).toBe(EMPTY_TREE_SHA)
  })

  it('PATCH ref: force なしの非 fast-forward は 422、force は通る', async () => {
    const { remote, send } = setup()
    const [c1] = remote.seed([{ 'a.md': '1' }, { 'a.md': '2' }])
    expect((await send('PATCH', '/git/refs/heads/main', { sha: c1, force: false })).status).toBe(
      422
    )
    expect((await send('PATCH', '/git/refs/heads/main', { sha: c1, force: true })).status).toBe(200)
    expect(remote.headOf()).toBe(c1)
  })

  it('認証・リポジトリ: 外れたトークンは 401、別のリポジトリ・消えたリポジトリは 404', async () => {
    const { remote, wire } = setup()
    const bad = await wire.fetch(`${API}`, { headers: { Authorization: 'Bearer nope' } })
    expect(bad.status).toBe(401)
    const other = await wire.fetch('https://api.github.com/repos/someone/else', { headers: AUTH })
    expect(other.status).toBe(404)
    remote.setRepoExists(false)
    expect((await wire.fetch(`${API}`, { headers: AUTH })).status).toBe(404)
  })

  it('リポジトリ名の大文字小文字は区別しない。別のリポジトリへの要求は別の操作名で数える', async () => {
    const { remote, wire } = setup()
    remote.putFile('a.md', new Uint8Array(), 'init')
    const upper = await wire.fetch('https://api.github.com/repos/Owner/REPO/git/ref/heads/main', {
      headers: AUTH,
    })
    expect(upper.status).toBe(200)
    expect(
      (await wire.fetch('https://api.github.com/repos/Owner/Repo', { headers: AUTH })).status
    ).toBe(200)
    await wire.fetch('https://api.github.com/repos/someone/else', { headers: AUTH })
    expect(remote.opCounts.get('otherRepo')).toBe(1)
    expect(remote.opCounts.get('getRepo')).toBe(1)
    // Request オブジェクトで渡されても同じ経路になる
    const viaRequest = await wire.fetch(new Request(`${API}/git/ref/heads/main`, { headers: AUTH }))
    expect(viaRequest.status).toBe(200)
  })

  it("failNext('getRepo') は別リポジトリ宛て（otherRepo）には効かない", async () => {
    const { remote, wire } = setup()
    remote.putFile('a.md', new Uint8Array(), 'init')
    remote.failNext('getRepo', 500)
    const other = await wire.fetch('https://api.github.com/repos/someone/else', { headers: AUTH })
    expect(other.status).toBe(404)
    // 故障は消費されず、自分のリポジトリへの次の getRepo で効く
    expect((await wire.fetch(API, { headers: AUTH })).status).toBe(500)
  })

  it('存在しない ref の PATCH は 422（実 GitHub の記憶。アプリは呼ばない）', async () => {
    const { remote, send } = setup()
    remote.putFile('a.md', new Uint8Array(), 'init')
    const head = remote.headOf()!
    const res = await send('PATCH', '/git/refs/heads/nope', { sha: head, force: true })
    expect(res.status).toBe(422)
  })

  it('アプリが呼ばない経路は黙って成功にせず、落とす', async () => {
    const { wire } = setup()
    await expect(
      wire.fetch(`${API}/contents/a.md`, { method: 'DELETE', headers: AUTH })
    ).rejects.toThrowError(UnhandledRouteError)
    await expect(
      wire.fetch('https://api.github.com/user/repos', { method: 'POST', headers: AUTH })
    ).rejects.toThrowError(UnhandledRouteError)
  })

  it('記録: メソッド・URL・ヘッダ・本文・cache・ステータスを受けた順に残す', async () => {
    const { remote, wire, send } = setup()
    remote.seed([{ 'a.md': '1' }])
    await wire.fetch(`${API}/git/ref/heads/main`, {
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      cache: 'no-store',
    })
    await send('POST', '/git/trees', { tree: [] })
    expect(wire.calls.map((c) => [c.n, c.device, c.method, c.status, c.cache])).toEqual([
      [1, 'D', 'GET', 200, 'no-store'],
      [2, 'D', 'POST', 201, undefined],
    ])
    expect(wire.calls[1].body).toEqual({ tree: [] })
    expect(wire.calls[0].headers).toEqual({
      authorization: 'Bearer tok',
      'content-type': 'application/json',
    })
  })
})

describe('故障注入', () => {
  it('failNext は次の 1 回だけ失敗させ、リクエストは反映しない', async () => {
    const { remote, get, send } = setup()
    const [c1] = remote.seed([{ 'a.md': '1' }, { 'a.md': '2' }])
    const head = remote.headOf()
    remote.failNext('updateRef', 500)
    expect((await send('PATCH', '/git/refs/heads/main', { sha: c1, force: true })).status).toBe(500)
    expect(remote.headOf()).toBe(head)
    expect((await send('PATCH', '/git/refs/heads/main', { sha: c1, force: true })).status).toBe(200)
    expect((await get('')).status).toBe(200)
  })

  it('failAlways は clearFaults まで失敗させ続ける', async () => {
    const { remote, get } = setup()
    remote.failAlways('getRepo', 503)
    expect((await get('')).status).toBe(503)
    expect((await get('')).status).toBe(503)
    remote.clearFaults()
    expect((await get('')).status).toBe(200)
  })

  it('rateLimit は、アプリの parseRateLimitResponse がレート制限と読む 403 を返す', async () => {
    const { remote, get } = setup()
    remote.rateLimit('getRef')
    const res = await get('/git/ref/heads/main')
    expect(res.status).toBe(403)
    expect(parseRateLimitResponse(res).isRateLimited).toBe(true)
    // 通常の応答はレート制限と読まれない
    expect(parseRateLimitResponse(await get('')).isRateLimited).toBe(false)
  })

  it('dropResponse(reject): リクエストは反映され、応答の代わりに通信エラーになる', async () => {
    const { remote, send } = setup()
    const [c1] = remote.seed([{ 'a.md': '1' }, { 'a.md': '2' }])
    remote.dropResponse('updateRef', 'reject')
    await expect(
      send('PATCH', '/git/refs/heads/main', { sha: c1, force: true })
    ).rejects.toThrowError(TypeError)
    expect(remote.headOf()).toBe(c1)
  })

  it('dropResponse(hang): リクエストは反映され、応答は返らない', async () => {
    const { remote, wire, send } = setup()
    const [c1] = remote.seed([{ 'a.md': '1' }, { 'a.md': '2' }])
    remote.dropResponse('updateRef')
    let settled = false
    void send('PATCH', '/git/refs/heads/main', { sha: c1, force: true }).then(
      () => (settled = true),
      () => (settled = true)
    )
    await new Promise((r) => setImmediate(r))
    expect(remote.headOf()).toBe(c1)
    expect(settled).toBe(false)
    expect(wire.calls[0].status).toBeNull()
    expect(wire.calls[0].fault).toBe('drop hang')
  })

  it('hold: 到着した呼び出しを止め、releaseNext で 1 件ずつ到着順に通す', async () => {
    const { remote, wire, send } = setup()
    const [c1, c2] = remote.seed([{ 'a.md': '1' }, { 'a.md': '2' }])
    remote.updateRef('main', c1, true)
    const gate = remote.hold('updateRef')
    const done: string[] = []
    const p1 = send('PATCH', '/git/refs/heads/main', { sha: c2, force: true }).then(() =>
      done.push('first')
    )
    const p2 = send('PATCH', '/git/refs/heads/main', { sha: c1, force: true }).then(() =>
      done.push('second')
    )
    await gate.arrived(2)
    expect(remote.headOf()).toBe(c1)
    gate.releaseNext()
    await p1
    expect(done).toEqual(['first'])
    expect(remote.headOf()).toBe(c2)
    gate.releaseNext()
    await p2
    expect(done).toEqual(['first', 'second'])
    expect(wire.calls.map((c) => c.status)).toEqual([200, 200])
  })
})
