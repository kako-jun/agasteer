/**
 * `SyncRemote` の両形式パリティ（#380 / #360 PR 8）。
 *
 * 同じ偽リモート（`FakeRemote`）の上に、GitHub 形式（`GitHubWire`＋`GithubRemote`）と
 * GitLab 形式（`GitLabWire`＋`GitLabRemote`）を載せ、同じシナリオを `describe.each` で流して、
 * 読み取り系の結果が同期先に依らず同じ形になることを固定する。形式ごとに違う点（空のリポジトリの判定の根拠、
 * ブランチ 404 の意味、ページ分割）は、後半の形式別のブロックで固定する。
 * 対象は読み取りだけ（Push は PR 9。上の層をまたぐ 2 端末のシナリオは、GitLab が画面から認識される PR 12 以降）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeRemote } from './fake-remote'
import { createGitHubWire } from './github-wire'
import { createGitLabWire } from './gitlab-wire'
import { GithubRemote } from '../../remote/github-remote'
import { GitLabRemote, TREE_MAX_PAGES } from '../../remote/gitlab-remote'
import { isRateLimitedFailure, type SyncRemote } from '../../remote/types'

const TOKEN = 'tok'
const T0 = Date.UTC(2026, 0, 1)

type Kind = 'github' | 'gitlab'

interface Env {
  kind: Kind
  fake: FakeRemote
  remote: SyncRemote
  calls: { method: string; url: string; headers: Record<string, string> }[]
  /** 別のトークンで作った同じ形式の窓口（401 の確認用） */
  withToken(token: string): SyncRemote
  /** 存在しないリポジトリ・プロジェクトへ向けた窓口（404 の確認用） */
  missing(): SyncRemote
}

function makeEnv(kind: Kind): Env {
  const fake = new FakeRemote({ now: () => T0, tokens: [TOKEN] })
  if (kind === 'github') {
    const wire = createGitHubWire({ remote: fake, repo: 'owner/repo' })
    vi.stubGlobal('fetch', wire.fetch)
    const make = (repoName: string, token: string) => new GithubRemote({ repoName, token })
    return {
      kind,
      fake,
      remote: make('owner/repo', TOKEN),
      calls: wire.calls,
      withToken: (t) => make('owner/repo', t),
      missing: () => make('owner/other', TOKEN),
    }
  }
  const wire = createGitLabWire({ remote: fake, project: 'group/sub/project' })
  vi.stubGlobal('fetch', wire.fetch)
  const make = (projectPath: string, token: string) => new GitLabRemote({ projectPath, token })
  return {
    kind,
    fake,
    remote: make('group/sub/project', TOKEN),
    calls: wire.calls,
    withToken: (t) => make('group/sub/project', t),
    missing: () => make('group/other', TOKEN),
  }
}

afterEach(() => vi.unstubAllGlobals())

/** blob だけの path → sha */
function blobs(entries: { path: string; type: string; sha: string }[]): Record<string, string> {
  return Object.fromEntries(entries.filter((e) => e.type === 'blob').map((e) => [e.path, e.sha]))
}

const FILES = {
  '.agasteer/notes/a/leaf.md': 'hello\n',
  '.agasteer/notes/metadata.json': '{"version":1}',
  'README.md': '# readme\n',
}

describe.each(['github', 'gitlab'] as const)('読み取りのパリティ（%s 形式）', (kind) => {
  let env: Env
  beforeEach(() => {
    env = makeEnv(kind)
  })

  it('getRepoInfo: 既定ブランチ', async () => {
    env.fake.seed([FILES])
    expect(await env.remote.getRepoInfo({ cache: 'no-store' })).toMatchObject({
      kind: 'ok',
      branch: 'main',
    })
  })

  it('getHead: 先端のコミット SHA', async () => {
    const [sha] = env.fake.seed([FILES])
    expect(await env.remote.getHead('main', { cache: 'no-store' })).toEqual({
      kind: 'ok',
      commitSha: sha,
    })
  })

  it('空のリポジトリ: getHead は empty', async () => {
    const info = await env.remote.getRepoInfo()
    expect(info).toMatchObject({ kind: 'ok', branch: 'main' })
    expect(await env.remote.getHead('main')).toEqual({ kind: 'empty' })
  })

  it('readTree: ファイルの集合（blob の path と SHA）がリモートと一致する', async () => {
    const [sha] = env.fake.seed([FILES])
    for (const purpose of ['pull', 'push', 'compare'] as const) {
      const tree = await env.remote.readTree(sha, { purpose })
      expect(tree.kind).toBe('ready')
      if (tree.kind !== 'ready') return
      const expected = Object.fromEntries([...env.fake.files(sha)].map(([p, f]) => [p, f.sha]))
      expect(blobs(tree.entries ?? [])).toEqual(expected)
    }
  })

  it('全ファイルを削除したコミットの tree は、読み取りで正当な空になる（pull・push）', async () => {
    const [, emptied] = env.fake.seed([FILES, {}])
    expect(await env.remote.readTree(emptied, { purpose: 'pull' })).toEqual({ kind: 'empty' })
    expect(await env.remote.readTree(emptied, { purpose: 'push' })).toEqual({ kind: 'empty' })
  })

  it('readBlob: 元のバイト列（BOM を落とさない）', async () => {
    const [sha] = env.fake.seed([{ 'a.md': '﻿abc' }])
    const tree = await env.remote.readTree(sha, { purpose: 'pull' })
    if (tree.kind !== 'ready') throw new Error('tree')
    const blobSha = blobs(tree.entries ?? [])['a.md']
    const blob = await env.remote.readBlob(blobSha)
    expect(blob.kind).toBe('ok')
    if (blob.kind !== 'ok') return
    expect([...blob.bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
  })

  it('readBlob: 無い blob は 404', async () => {
    env.fake.seed([FILES])
    expect(await env.remote.readBlob('0'.repeat(40))).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  it('readFileAtCommit: そのコミットの本文（コミットを固定して読む）', async () => {
    const [c1, c2] = env.fake.seed([{ 'a.md': 'v1' }, { 'a.md': 'v2' }])
    const sha1 = env.fake.files(c1).get('a.md')!.sha
    const sha2 = env.fake.files(c2).get('a.md')!.sha
    expect(await env.remote.readFileAtCommit(c1, { path: 'a.md', sha: sha1 })).toEqual({
      kind: 'ok',
      text: 'v1',
    })
    expect(await env.remote.readFileAtCommit(c2, { path: 'a.md', sha: sha2 })).toEqual({
      kind: 'ok',
      text: 'v2',
    })
  })

  it('readFileAtHead: 先端の本文 / 無いファイルは 404', async () => {
    env.fake.seed([FILES])
    expect(await env.remote.readFileAtHead('.agasteer/notes/metadata.json')).toEqual({
      kind: 'ok',
      text: '{"version":1}',
    })
    expect(await env.remote.readFileAtHead('nothing.md')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  it('getCommitInfo: 親と日時（stale 診断用）', async () => {
    const [c1, c2] = env.fake.seed([{ 'a.md': 'v1' }, { 'a.md': 'v2' }])
    const first = await env.remote.getCommitInfo(c1)
    expect(first).toMatchObject({ kind: 'ok', parentSha: null })
    const second = await env.remote.getCommitInfo(c2)
    expect(second).toMatchObject({ kind: 'ok', parentSha: c1 })
    if (second.kind === 'ok') expect(Date.parse(second.committedAt ?? '')).toBe(T0)
  })

  it('verifyHead: 読み直した先端', async () => {
    const [sha] = env.fake.seed([FILES])
    expect(await env.remote.verifyHead('main')).toEqual({ httpStatus: 200, refSha: sha })
  })

  it('checkConnection: 成功', async () => {
    env.fake.seed([FILES])
    expect(await env.remote.checkConnection({ cache: 'no-store' })).toEqual({ kind: 'ok' })
  })

  it('checkConnection: 無効なトークンは stage user・401', async () => {
    env.fake.seed([FILES])
    expect(await env.withToken('bad').checkConnection()).toEqual({
      kind: 'failed',
      stage: 'user',
      failure: { kind: 'http', httpStatus: 401 },
    })
  })

  it('checkConnection: 存在しないリポジトリは stage repo・404', async () => {
    env.fake.seed([FILES])
    expect(await env.missing().checkConnection()).toEqual({
      kind: 'failed',
      stage: 'repo',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  it('401（getRepoInfo・getHead）は http 401 の失敗', async () => {
    env.fake.seed([FILES])
    const bad = env.withToken('bad')
    expect(await bad.getRepoInfo()).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 401 },
    })
    expect(await bad.getHead('main')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 401 },
    })
  })

  it('5xx は http の失敗（レート制限ではない）', async () => {
    env.fake.seed([FILES])
    env.fake.failNext('getRepo', 502)
    env.fake.failNext('getRef', 503)
    const info = await env.remote.getRepoInfo()
    const head = await env.remote.getHead('main')
    expect(info).toEqual({ kind: 'failed', failure: { kind: 'http', httpStatus: 502 } })
    expect(head).toEqual({ kind: 'failed', failure: { kind: 'http', httpStatus: 503 } })
  })

  it('レート制限は、リポジトリ情報の段階でもブランチの段階でも rateLimitInfo つきの失敗', async () => {
    env.fake.seed([FILES])
    env.fake.rateLimit('getRepo')
    env.fake.rateLimit('getRef')
    const info = await env.remote.getRepoInfo()
    const head = await env.remote.getHead('main')
    for (const r of [info, head]) {
      expect(r.kind).toBe('failed')
      if (r.kind === 'failed') {
        expect(isRateLimitedFailure(r.failure)).toBe(true)
        if (isRateLimitedFailure(r.failure)) {
          expect(r.failure.rateLimitInfo.isRateLimited).toBe(true)
          expect(r.failure.rateLimitInfo.remainingSeconds).toBeDefined()
        }
      }
    }
  })

  it('権限のない 403（レート制限でない）は、レート制限にも権限不足の印にもならない', async () => {
    env.fake.seed([FILES])
    env.fake.failNext('getRepo', 403, 'Forbidden')
    const info = await env.remote.getRepoInfo()
    expect(info).toEqual({ kind: 'failed', failure: { kind: 'http', httpStatus: 403 } })
  })

  it('通信例外（応答なし）は例外のまま上へ（通信エラー E-1017 の経路）', async () => {
    env.fake.seed([FILES])
    env.fake.dropResponse('getRef', 'reject')
    await expect(env.remote.getHead('main')).rejects.toThrow(TypeError)
  })
})

describe('GitLab 形式だけの規則', () => {
  let env: Env
  let gl: GitLabRemote
  beforeEach(() => {
    env = makeEnv('gitlab')
    gl = env.remote as GitLabRemote
  })

  const gitlabUrls = () => env.calls.map((c) => c.url)

  it('トークンは PRIVATE-TOKEN だけで送り、GET に Content-Type を付けない（preflight の許可どおり）', async () => {
    env.fake.seed([FILES])
    await gl.getRepoInfo({ cache: 'no-store' })
    expect(env.calls[0].headers).toEqual({ 'private-token': TOKEN })
    expect(env.calls[0].url).toBe('https://gitlab.com/api/v4/projects/group%2Fsub%2Fproject')
  })

  it('getRepoInfo: empty_repo を isEmpty として返す', async () => {
    expect(await gl.getRepoInfo()).toMatchObject({ kind: 'ok', branch: 'main', isEmpty: true })
    env.fake.seed([FILES])
    expect(await gl.getRepoInfo()).toMatchObject({ kind: 'ok', isEmpty: false })
  })

  it('空の判定は empty_repo だけ: empty_repo: false のブランチ 404 は空にせず失敗（E-1005）', async () => {
    env.fake.seed([FILES])
    expect(await gl.getHead('no-such-branch')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  it('getHead: ブランチ 404 で、先に getRepoInfo が empty_repo:false を見ていれば、プロジェクトを読み直さない', async () => {
    env.fake.seed([FILES])
    await gl.getRepoInfo()
    env.calls.length = 0
    expect(await gl.getHead('no-such-branch')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
    expect(env.calls).toHaveLength(1)
  })

  it('getHead: ブランチ 404 で、手元のキャッシュが空でも、プロジェクトを読み直して空を判定する', async () => {
    await gl.getRepoInfo()
    env.calls.length = 0
    expect(await gl.getHead('main')).toEqual({ kind: 'empty' })
    expect(env.calls).toHaveLength(2)
  })

  it('getHead: getRepoInfo で空を見たあと他端末が最初の Push をしたら、ブランチ 404 でも空にしない（D1）', async () => {
    expect(await gl.getRepoInfo()).toMatchObject({ isEmpty: true })
    env.fake.seed([FILES]) // 他端末の最初の Push
    expect(await gl.getHead('no-such-branch')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  it('getHead: getRepoInfo をしていなければ、ブランチ 404 のときだけプロジェクトを読む', async () => {
    expect(await gl.getHead('main')).toEqual({ kind: 'empty' })
    expect(gitlabUrls()).toEqual([
      'https://gitlab.com/api/v4/projects/group%2Fsub%2Fproject/repository/branches/main',
      'https://gitlab.com/api/v4/projects/group%2Fsub%2Fproject',
    ])
  })

  it('readTree: ref はコミット SHA・keyset・recursive・per_page=100 で、最後のページまで追う', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 250; i++)
      files[`.agasteer/notes/n/${String(i).padStart(3, '0')}.md`] = `${i}`
    const [sha] = env.fake.seed([files])
    const tree = await gl.readTree(sha, { purpose: 'pull' })
    expect(tree.kind).toBe('ready')
    if (tree.kind !== 'ready') return
    expect(Object.keys(blobs(tree.entries ?? []))).toHaveLength(250)
    // 中間の tree（.agasteer・notes・n）も返る（recursive の応答）
    expect((tree.entries ?? []).filter((e) => e.type === 'tree').map((e) => e.path)).toEqual([
      '.agasteer',
      '.agasteer/notes',
      '.agasteer/notes/n',
    ])
    const urls = gitlabUrls()
    expect(urls).toHaveLength(3) // 253 件 = 100 + 100 + 53
    expect(urls[0]).toContain(`ref=${sha}`)
    for (const u of urls) {
      expect(u).toContain('recursive=true')
      expect(u).toContain('per_page=100')
      expect(u).toContain('pagination=keyset')
    }
    expect(urls[1]).toContain('page_token=100')
  })

  it('readTree: 途中のページが失敗したら、全体を失敗にする（途中までを成功にしない）', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 250; i++) files[`f${i}.md`] = `${i}`
    const [sha] = env.fake.seed([files])
    let n = 0
    env.fake.onBefore('getTree', () => {
      if (++n === 2) env.fake.failNext('getTree', 500)
    })
    expect(await gl.readTree(sha, { purpose: 'pull' })).toEqual({
      kind: 'failed',
      stage: 'tree',
      failure: { kind: 'http', httpStatus: 500 },
    })
  })

  it('readTree: ページ数が上限（1,000）を超えたら truncated', async () => {
    let pages = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        pages++
        return new Response(
          JSON.stringify([{ id: 'a'.repeat(40), path: `f${pages}`, type: 'blob', mode: '100644' }]),
          {
            status: 200,
            headers: { Link: '<https://gitlab.com/api/v4/next>; rel="next"' },
          }
        )
      })
    )
    const r = await new GitLabRemote({ projectPath: 'g/p', token: 't' }).readTree('c', {
      purpose: 'pull',
    })
    expect(r).toEqual({ kind: 'failed', stage: 'tree', failure: { kind: 'truncated' } })
    expect(pages).toBe(TREE_MAX_PAGES)
  })

  it.each([
    ['他ホスト', 'https://evil.example/api/v4/projects/1/repository/tree?page_token=x'],
    ['http', 'http://gitlab.com/api/v4/projects/1/repository/tree?page_token=x'],
    ['相対 URL', '/api/v4/projects/1/repository/tree?page_token=x'],
    ['ユーザー情報で偽装', 'https://gitlab.com@evil.example/api/v4/projects/1/tree'],
    ['api/v4 の外', 'https://gitlab.com/other/tree?page_token=x'],
    ['api/v4 から抜ける', 'https://gitlab.com/api/v4/../../evil'],
  ])(
    'readTree: Link の next が %s なら追わず（トークンを送らず）malformed（D2）',
    async (_n, next) => {
      const fetchMock = vi.fn(
        async () =>
          new Response(
            JSON.stringify([{ id: 'a'.repeat(40), path: 'f', type: 'blob', mode: '100644' }]),
            {
              status: 200,
              headers: { Link: `<${next}>; rel="next"` },
            }
          )
      )
      vi.stubGlobal('fetch', fetchMock)
      const r = await new GitLabRemote({ projectPath: 'g/p', token: 'secret' }).readTree('c', {
        purpose: 'pull',
      })
      expect(r).toEqual({
        kind: 'failed',
        stage: 'tree',
        failure: { kind: 'malformed', httpStatus: 200 },
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }
  )

  it('readTree: 存在しない ref のツリー 404 は空と推論せず失敗にする', async () => {
    env.fake.seed([FILES])
    expect(await gl.readTree('f'.repeat(40), { purpose: 'pull' })).toEqual({
      kind: 'failed',
      stage: 'tree',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  it('readTree: 応答の形が壊れていたら malformed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"not":"an array"}', { status: 200 }))
    )
    const r = await new GitLabRemote({ projectPath: 'g/p', token: 't' }).readTree('c', {
      purpose: 'pull',
    })
    expect(r).toEqual({
      kind: 'failed',
      stage: 'tree',
      failure: { kind: 'malformed', httpStatus: 200 },
    })
  })

  it('readFileAtCommit は blob SHA の raw で読む（パスで読まない）', async () => {
    const [c] = env.fake.seed([{ 'a.md': 'v1' }])
    const sha = env.fake.files(c).get('a.md')!.sha
    await gl.readFileAtCommit(c, { path: 'a.md', sha })
    expect(gitlabUrls()).toEqual([
      `https://gitlab.com/api/v4/projects/group%2Fsub%2Fproject/repository/blobs/${sha}/raw`,
    ])
  })

  it('接続テスト: GET /user を呼ばず、プロジェクトの読み取り＋ツリー 1 回だけ', async () => {
    env.fake.seed([FILES])
    expect(await gl.checkConnection({ cache: 'no-store' })).toEqual({ kind: 'ok' })
    const urls = gitlabUrls()
    expect(urls).toHaveLength(2)
    expect(urls.some((u) => /\/user(\?|$)/.test(u))).toBe(false)
    expect(urls[0]).toMatch(/\/projects\/group%2Fsub%2Fproject$/)
    expect(urls[1]).toContain('/repository/tree?')
    expect(urls[1]).toContain('per_page=1')
  })

  it('接続テスト: 空のリポジトリはツリーを読まない', async () => {
    expect(await gl.checkConnection()).toEqual({ kind: 'ok' })
    expect(env.calls).toHaveLength(1)
  })

  it('403 insufficient_granular_scope は、どの段階でも insufficientScope の印（権限名は持たない）', async () => {
    env.fake.seed([FILES])
    // プロジェクトの読み取り
    env.fake.failNext('getRepo', 403, 'insufficient_granular_scope')
    expect(await gl.checkConnection()).toEqual({
      kind: 'failed',
      stage: 'repo',
      failure: { kind: 'http', httpStatus: 403, insufficientScope: true },
    })
    // ツリーの読み取り（Repository: Read が無い）
    env.fake.failNext('getTree', 403, 'insufficient_granular_scope')
    expect(await gl.checkConnection()).toEqual({
      kind: 'failed',
      stage: 'repo',
      failure: { kind: 'http', httpStatus: 403, insufficientScope: true },
    })
    // Pull 側の読み取り
    env.fake.failNext('getBlob', 403, 'insufficient_granular_scope')
    expect(await gl.readBlob('a'.repeat(40))).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 403, insufficientScope: true },
    })
  })

  it('429 は常に「約 60 秒」（Retry-After はブラウザから読めない）', async () => {
    env.fake.seed([FILES])
    env.fake.rateLimit('getRepo')
    const r = await gl.getRepoInfo()
    expect(r).toEqual({
      kind: 'failed',
      failure: {
        kind: 'http',
        httpStatus: 429,
        rateLimitInfo: { isRateLimited: true, remainingSeconds: 60 },
      },
    })
  })

  it('Push 系はまだ実装していない（PR 9）', async () => {
    await expect(gl.initEmptyRepo()).rejects.toThrow(/PR 9/)
    await expect(
      gl.commitTree({ branch: 'main', baseCommitSha: null, entries: [], startedAt: 0 })
    ).rejects.toThrow(/PR 9/)
  })
})
