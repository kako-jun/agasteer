/**
 * `SyncRemote` の両形式パリティ（#380 / #360 PR 8）。
 *
 * 同じ偽リモート（`FakeRemote`）の上に、GitHub 形式（`GitHubWire`＋`GithubRemote`）と
 * GitLab 形式（`GitLabWire`＋`GitLabRemote`）を載せ、同じシナリオを `describe.each` で流して、
 * 読み取り系の結果が同期先に依らず同じ形になることを固定する。形式ごとに違う点（空のリポジトリの判定の根拠、
 * ブランチ 404 の意味、ページ分割）は、後半の形式別のブロックで固定する。
 * 対象は読み取りだけ（本文のまとめ取り `openBlobBatch`（PR 10）を含む。Push は `push-parity.test.ts`・`push-gitlab.test.ts`（PR 9）。上の層をまたぐ 2 端末のシナリオは、GitLab が画面から認識される PR 12 以降）。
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
  calls: { method: string; url: string; headers: Record<string, string>; cache?: string }[]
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

  it.each([3, 31])(
    'openBlobBatch: %i 件の本文を、そのコミットの中身で返す（テキスト・バイト列。#382）',
    async (n) => {
      const files: Record<string, string> = {}
      for (let i = 0; i < n; i++) files[`.agasteer/notes/N/l${i}.md`] = `本文 ${i}\r\n`
      const [c1] = env.fake.seed([files])
      env.fake.seed([{ ...files, '.agasteer/notes/N/l0.md': 'changed' }])
      const list = [...env.fake.files(c1)].map(([path, f]) => ({ path, sha: f.sha }))
      const batch = await env.remote.openBlobBatch({ commitSha: c1, scope: 'notes', files: list })
      for (const f of list) {
        expect(await batch.readText(f)).toEqual({ kind: 'ok', text: files[f.path] })
        const bytes = await batch.readBytes(f)
        expect(bytes.kind === 'ok' && [...bytes.bytes]).toEqual([...env.fake.getBlob(f.sha)])
      }
    }
  )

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
      step: 'tree',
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

  it('initEmptyRepo は初期コミットを作らず deferred（通信しない）。差分の無い commitTree は送らずに失敗（#381）', async () => {
    expect(await gl.initEmptyRepo()).toEqual({ kind: 'deferred' })
    expect(
      await gl.commitTree({ branch: 'main', baseCommitSha: null, entries: [], startedAt: 0 })
    ).toEqual({ kind: 'failed', stage: 'commit', failure: { kind: 'malformed' } })
    expect(env.calls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// ここから先: 追加の観点（#380 テスト強化）。形式に依らないものは describe.each、GitLab 専用は fetch スタブ
// ---------------------------------------------------------------------------

describe.each(['github', 'gitlab'] as const)('読み取りの境界・本文の同一性（%s 形式）', (kind) => {
  let env: Env
  beforeEach(() => {
    env = makeEnv(kind)
  })

  it('verifyHead: 404・5xx は {httpStatus, refSha: null}', async () => {
    env.fake.seed([FILES])
    env.fake.failNext('getRef', 404)
    expect(await env.remote.verifyHead('main')).toEqual({ httpStatus: 404, refSha: null })
    env.fake.failNext('getRef', 503)
    expect(await env.remote.verifyHead('main')).toEqual({ httpStatus: 503, refSha: null })
  })

  it('verifyHead: レート制限でも refSha は null（例外にしない）', async () => {
    env.fake.seed([FILES])
    env.fake.rateLimit('getRef')
    const r = await env.remote.verifyHead('main')
    expect(r.refSha).toBeNull()
    expect(r.httpStatus).toBe(kind === 'github' ? 403 : 429)
  })

  it('getCommitInfo: 存在しないコミットは http 404 の失敗', async () => {
    env.fake.seed([FILES])
    expect(await env.remote.getCommitInfo('9'.repeat(40))).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  describe('本文は両形式で同じ文字列になる（readFileAtCommit・readFileAtHead）', () => {
    const enc = (s: string) => new TextEncoder().encode(s)
    const cases: [string, Uint8Array][] = [
      ['BOM 付き', new Uint8Array([0xef, 0xbb, 0xbf, ...enc('abc')])],
      ['CRLF', enc('a\r\nb\r\n')],
      ['不正な UTF-8', new Uint8Array([0x61, 0xff, 0xfe, 0x62])],
      ['絵文字（サロゲートペア）', enc('a😀👨‍👩‍👧b')],
      ['日本語', enc('こんにちは\n')],
    ]
    it.each(cases)('%s', async (_name, bytes) => {
      const c = env.fake.putFile('a.md', bytes, 'put')
      const sha = env.fake.files(c.sha).get('a.md')!.sha
      const expected = new TextDecoder().decode(bytes)
      expect(await env.remote.readFileAtCommit(c.sha, { path: 'a.md', sha })).toEqual({
        kind: 'ok',
        text: expected,
      })
      expect(await env.remote.readFileAtHead('a.md')).toEqual({ kind: 'ok', text: expected })
    })
  })

  it('readFileAtCommit: 空ファイルは空文字列', async () => {
    const c = env.fake.putFile('empty.md', new Uint8Array(0), 'put')
    const sha = env.fake.files(c.sha).get('empty.md')!.sha
    expect(await env.remote.readFileAtCommit(c.sha, { path: 'empty.md', sha })).toEqual({
      kind: 'ok',
      text: '',
    })
  })

  it('D4: 空のリポジトリの readFileAtHead は http 404（409 にならない）', async () => {
    expect(await env.remote.readFileAtHead('a.md')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  it('readBlob: 0 バイトのファイルは空のバイト列', async () => {
    const c = env.fake.putFile('empty.md', new Uint8Array(0), 'put')
    const sha = env.fake.files(c.sha).get('empty.md')!.sha
    const blob = await env.remote.readBlob(sha)
    expect(blob.kind).toBe('ok')
    if (blob.kind === 'ok') expect(blob.bytes.length).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// GitLab 形式だけ: fetch スタブで応答の形を直接作る（偽リモートでは作れない壊れた応答・境界）
// ---------------------------------------------------------------------------

const SECRET = 'glpat-SECRET-TOKEN-VALUE'
const API_BASE = 'https://gitlab.com/api/v4'
const PROJ = `${API_BASE}/projects/g%2Fp`
const sha40 = (n: number) => n.toString(16).padStart(40, '0')
const PROJECT_OK = { default_branch: 'main', empty_repo: false }

function res(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return new Response(text, { status, headers })
}

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>
function stub(handler: Handler) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init)
  )
  vi.stubGlobal('fetch', fn)
  return fn
}
/** プロジェクトの読み取りは成功させ、それ以外の URL に `other` を返す */
const withProject = (other: Handler, project: unknown = PROJECT_OK): Handler => {
  return (url, init) => (url === PROJ ? res(200, project) : other(url, init))
}
const gl = () => new GitLabRemote({ projectPath: 'g/p', token: SECRET })
const treeItem = (n: number) => ({ id: sha40(n), path: `f${n}.md`, type: 'blob', mode: '100644' })

describe('GitLab: ツリーのページ数の境界', () => {
  /** n ページあり、最後のページだけ Link が無い。1 ページ 1 件 */
  function pages(n: number) {
    let i = 0
    return stub(() => {
      i++
      return res(
        200,
        [treeItem(i)],
        i < n
          ? { Link: `<${API_BASE}/projects/g%2Fp/repository/tree?page_token=${i}>; rel="next"` }
          : {}
      )
    })
  }

  it.each([
    [TREE_MAX_PAGES - 1, 'ready'],
    [TREE_MAX_PAGES, 'ready'],
  ])('%i ページ（最後のページに Link なし）は %s で、取得はそのページ数', async (n, kind) => {
    const fn = pages(n)
    const r = await gl().readTree('c', { purpose: 'pull' })
    expect(r.kind).toBe(kind)
    if (r.kind === 'ready') expect(r.entries).toHaveLength(n)
    expect(fn).toHaveBeenCalledTimes(n)
  })

  it('1,001 ページ目がある（1,000 ページ目に next）なら truncated で、取得はちょうど 1,000 回', async () => {
    const fn = pages(TREE_MAX_PAGES + 1)
    expect(await gl().readTree('c', { purpose: 'pull' })).toEqual({
      kind: 'failed',
      stage: 'tree',
      failure: { kind: 'truncated' },
    })
    expect(fn).toHaveBeenCalledTimes(TREE_MAX_PAGES)
  })

  it('先頭ページが 0 件でも Link があれば追い、2 ページ目の 1 件で ready（空にしない）', async () => {
    let i = 0
    stub(() => {
      i++
      return i === 1
        ? res(200, [], {
            Link: `<${API_BASE}/projects/g%2Fp/repository/tree?page_token=1>; rel="next"`,
          })
        : res(200, [treeItem(1)])
    })
    const r = await gl().readTree('c', { purpose: 'pull' })
    expect(r).toMatchObject({ kind: 'ready', entries: [{ path: 'f1.md', sha: sha40(1) }] })
  })
})

describe('GitLab: 1 ページの件数の境界（偽リモート）', () => {
  it.each([
    [99, 1],
    [100, 1],
    [101, 2],
  ])(
    '%i 件のファイルはリクエスト %i 回で、path・sha の欠落も重複もない',
    async (count, requests) => {
      const env = makeEnv('gitlab')
      const files: Record<string, string> = {}
      for (let i = 0; i < count; i++) files[`f${String(i).padStart(3, '0')}.md`] = `body ${i}`
      const [c] = env.fake.seed([files])
      const r = await env.remote.readTree(c, { purpose: 'pull' })
      expect(env.calls).toHaveLength(requests)
      expect(r.kind).toBe('ready')
      if (r.kind !== 'ready') return
      const entries = r.entries ?? []
      expect(entries).toHaveLength(count)
      expect(new Set(entries.map((e) => e.path)).size).toBe(count)
      expect(blobs(entries)).toEqual(
        Object.fromEntries([...env.fake.files(c)].map(([p, f]) => [p, f.sha]))
      )
    }
  )
})

describe('GitLab: getHead の表', () => {
  const BRANCH = `${PROJ}/repository/branches/main`

  it('empty_repo:false で getRepoInfo 済みなら、404 は再読込せず http 404', async () => {
    const fn = stub((url) =>
      url === PROJ ? res(200, PROJECT_OK) : res(404, { message: '404 Branch Not Found' })
    )
    const r = gl()
    await r.getRepoInfo()
    expect(await r.getHead('main')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('プロジェクト自体が 404 なら失敗（empty にしない）', async () => {
    stub(() => res(404, { message: '404 Project Not Found' }))
    expect(await gl().getHead('main')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  it.each([401, 403, 500, 502])(
    'ブランチ 404 のあとのプロジェクトの読み取りが %i なら、その失敗',
    async (status) => {
      stub((url) => (url === BRANCH ? res(404, {}) : res(status, '<html>x</html>')))
      expect(await gl().getHead('main')).toEqual({
        kind: 'failed',
        failure: { kind: 'http', httpStatus: status },
      })
    }
  )

  it('ブランチ 404 のあとのプロジェクトの読み取りが 429 なら、60 秒の制限の失敗', async () => {
    stub((url) => (url === BRANCH ? res(404, {}) : res(429, 'Rate limit exceeded')))
    const r = await gl().getHead('main')
    expect(r).toEqual({
      kind: 'failed',
      failure: {
        kind: 'http',
        httpStatus: 429,
        rateLimitInfo: { isRateLimited: true, remainingSeconds: 60 },
      },
    })
  })

  it.each([
    ['empty_repo が欠落', { default_branch: 'main' }],
    ['empty_repo が文字列 "true"', { default_branch: 'main', empty_repo: 'true' }],
    ['empty_repo が null', { default_branch: 'main', empty_repo: null }],
    ['本文が null', null],
  ])('%s のときは空でない扱いで、ブランチ 404 は http 404', async (_n, project) => {
    stub((url) => (url === BRANCH ? res(404, {}) : res(200, JSON.stringify(project))))
    expect(await gl().getHead('main')).toEqual({
      kind: 'failed',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  it.each([
    ['commit が無い', {}],
    ['commit.id が無い', { commit: {} }],
    ['commit.id が空文字', { commit: { id: '' } }],
    ['commit.id が数値', { commit: { id: 5 } }],
    ['JSON でない', 'not json'],
  ])('ブランチ 200 でも %s なら malformed', async (_n, body) => {
    stub(() => res(200, body))
    expect(await gl().getHead('main')).toEqual({
      kind: 'failed',
      failure: { kind: 'malformed', httpStatus: 200 },
    })
  })

  it.each([
    ['null', { default_branch: null, empty_repo: false }],
    ['数値', { default_branch: 123, empty_repo: false }],
    ['空文字', { default_branch: '', empty_repo: false }],
    ['欠落', { empty_repo: false }],
  ])('default_branch が %s でも getRepoInfo の branch は main', async (_n, project) => {
    stub(() => res(200, project))
    expect(await gl().getRepoInfo()).toEqual({ kind: 'ok', branch: 'main', isEmpty: false })
  })
})

describe('GitLab: 失敗の正規化', () => {
  type Call = (r: GitLabRemote) => Promise<unknown>
  /** 呼び出しと、失敗がどう包まれるか */
  const ops: [string, Call, (f: unknown, status: number) => unknown][] = [
    [
      'readTree',
      (r) => r.readTree(sha40(1), { purpose: 'pull' }),
      (f) => ({ kind: 'failed', stage: 'tree', failure: f }),
    ],
    ['readBlob', (r) => r.readBlob(sha40(1)), (f) => ({ kind: 'failed', failure: f })],
    ['readFileAtHead', (r) => r.readFileAtHead('a.md'), (f) => ({ kind: 'failed', failure: f })],
    ['getCommitInfo', (r) => r.getCommitInfo(sha40(1)), (f) => ({ kind: 'failed', failure: f })],
    ['getHead', (r) => r.getHead('main'), (f) => ({ kind: 'failed', failure: f })],
  ]
  const html = '<html><body>Bad Gateway</body></html>'

  describe.each(ops)('%s', (_name, call, wrap) => {
    it.each([
      [401, '{"message":"401 Unauthorized"}'],
      [500, html],
      [502, html],
      [503, ''],
    ])('%i（本文 %#）は http の失敗（本文は読まない・例外にしない）', async (status, body) => {
      stub(withProject(() => res(status, body)))
      expect(await call(gl())).toEqual(wrap({ kind: 'http', httpStatus: status }, status))
    })

    it.each([
      ['text/plain', 'Rate limit exceeded; see https://docs.gitlab.com/'],
      ['HTML', html],
      ['JSON', '{"message":"slow down"}'],
      ['空', ''],
    ])('429（本文 %s）は本文に関わらず 60 秒の制限', async (_k, body) => {
      stub(withProject(() => res(429, body)))
      expect(await call(gl())).toEqual(
        wrap(
          {
            kind: 'http',
            httpStatus: 429,
            rateLimitInfo: { isRateLimited: true, remainingSeconds: 60 },
          },
          429
        )
      )
    })

    it('403 insufficient_granular_scope は insufficientScope の印（権限名は失敗に入らない）', async () => {
      stub(
        withProject(() =>
          res(403, {
            error: 'insufficient_granular_scope',
            error_description: 'requires [Repository: Read]',
          })
        )
      )
      const r = await call(gl())
      expect(r).toEqual(wrap({ kind: 'http', httpStatus: 403, insufficientScope: true }, 403))
      expect(JSON.stringify(r)).not.toContain('Repository: Read')
    })

    it.each([
      ['error が別の値', '{"error":"insufficient_scope"}'],
      ['message だけ', '{"message":"403 Forbidden"}'],
      ['HTML', '<html>403</html>'],
      ['空本文', ''],
    ])('403 で %s なら印は付かない', async (_k, body) => {
      stub(withProject(() => res(403, body)))
      expect(await call(gl())).toEqual(wrap({ kind: 'http', httpStatus: 403 }, 403))
    })

    it('403 で error_description が別の権限（User: Read）でも印は付き、権限名は失敗に入らない', async () => {
      stub(
        withProject(() =>
          res(403, {
            error: 'insufficient_granular_scope',
            error_description: 'requires [User: Read]',
          })
        )
      )
      const r = await call(gl())
      expect(r).toEqual(wrap({ kind: 'http', httpStatus: 403, insufficientScope: true }, 403))
      expect(JSON.stringify(r)).not.toContain('User: Read')
    })
  })

  it('verifyHead は 401・429・5xx（HTML 本文）でも例外にせず {httpStatus, refSha: null}', async () => {
    for (const status of [401, 403, 429, 502]) {
      stub(() => res(status, html))
      expect(await gl().verifyHead('main')).toEqual({ httpStatus: status, refSha: null })
    }
  })

  it('verifyHead: 200 でも本文が壊れていれば refSha は null', async () => {
    stub(() => res(200, 'not json'))
    expect(await gl().verifyHead('main')).toEqual({ httpStatus: 200, refSha: null })
  })

  it.each([401, 429])('ツリーの 2 ページ目の %i は tree 段階の失敗', async (status) => {
    let i = 0
    stub(() => {
      i++
      return i === 1
        ? res(200, [treeItem(1)], { Link: `<${PROJ}/repository/tree?page_token=1>; rel="next"` })
        : res(status, 'x')
    })
    const r = await gl().readTree('c', { purpose: 'pull' })
    expect(r).toMatchObject({
      kind: 'failed',
      stage: 'tree',
      failure: { kind: 'http', httpStatus: status },
    })
  })

  /** json() / arrayBuffer() が例外を投げる応答 */
  const brokenBody = (): Response =>
    ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: () => Promise.reject(new SyntaxError('Unexpected end of JSON input')),
      arrayBuffer: () => Promise.reject(new TypeError('network error')),
      clone() {
        return this
      },
    }) as unknown as Response

  it('json() が例外のとき: getRepoInfo・readTree・getCommitInfo は malformed', async () => {
    stub(() => brokenBody())
    const m = { kind: 'malformed', httpStatus: 200 }
    expect(await gl().getRepoInfo()).toEqual({ kind: 'failed', failure: m })
    expect(await gl().readTree('c', { purpose: 'pull' })).toEqual({
      kind: 'failed',
      stage: 'tree',
      failure: m,
    })
    expect(await gl().getCommitInfo('c')).toEqual({ kind: 'failed', failure: m })
  })

  it('arrayBuffer() が例外のとき、readBlob は malformed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    stub(() => brokenBody())
    expect(await gl().readBlob(sha40(1))).toEqual({
      kind: 'failed',
      failure: { kind: 'malformed', httpStatus: 200 },
    })
    warn.mockRestore()
  })
})

describe('GitLab: getCommitInfo の形', () => {
  const info = (body: unknown) => {
    stub(() => res(200, body))
    return gl().getCommitInfo('c')
  }

  it('parent_ids が空なら parentSha は null', async () => {
    expect(await info({ parent_ids: [], committed_date: '2026-01-01T00:00:00Z' })).toEqual({
      kind: 'ok',
      parentSha: null,
      committedAt: '2026-01-01T00:00:00Z',
    })
  })

  it('複数の親は先頭を返す', async () => {
    expect(await info({ parent_ids: ['p1', 'p2'] })).toMatchObject({ parentSha: 'p1' })
  })

  it('parent_ids が欠落・配列でなければ null', async () => {
    expect(await info({})).toMatchObject({ parentSha: null })
    expect(await info({ parent_ids: 'p1' })).toMatchObject({ parentSha: null })
  })

  it('committed_date が欠落なら committedAt は undefined', async () => {
    expect(await info({ parent_ids: [] })).toEqual({
      kind: 'ok',
      parentSha: null,
      committedAt: undefined,
    })
  })

  it('+09:00 形式の日時は同じ瞬間を指す（Z 形式と同じ時刻に解釈される）', async () => {
    const r = await info({ parent_ids: [], committed_date: '2026-01-01T09:00:00.000+09:00' })
    expect(r.kind === 'ok' && Date.parse(r.committedAt ?? '')).toBe(Date.UTC(2026, 0, 1))
  })
})

describe('GitLab: 接続テスト（checkConnection）', () => {
  let env: Env
  beforeEach(() => {
    env = makeEnv('gitlab')
  })

  it('全ファイルを削除したコミット（空のツリー）でも ok', async () => {
    env.fake.seed([FILES, {}])
    expect(await env.remote.checkConnection()).toEqual({ kind: 'ok' })
  })

  it('既定ブランチが読めない（ツリー 404）なら repo 段階の 404', async () => {
    env.fake.seed([FILES])
    env.fake.failNext('getTree', 404, '404 Tree Not Found')
    expect(await env.remote.checkConnection()).toEqual({
      kind: 'failed',
      stage: 'repo',
      step: 'tree',
      failure: { kind: 'http', httpStatus: 404 },
    })
  })

  it('ツリーの 401 は repo 段階（user 段階にしない）', async () => {
    env.fake.seed([FILES])
    env.fake.failNext('getTree', 401)
    expect(await env.remote.checkConnection()).toEqual({
      kind: 'failed',
      stage: 'repo',
      step: 'tree',
      failure: { kind: 'http', httpStatus: 401 },
    })
  })

  it('ツリーの 429 は repo 段階の 60 秒制限', async () => {
    env.fake.seed([FILES])
    env.fake.rateLimit('getTree')
    expect(await env.remote.checkConnection()).toMatchObject({
      kind: 'failed',
      stage: 'repo',
      failure: { kind: 'http', httpStatus: 429, rateLimitInfo: { remainingSeconds: 60 } },
    })
  })

  it('プロジェクトの 429 は repo 段階の 60 秒制限', async () => {
    env.fake.rateLimit('getRepo')
    expect(await env.remote.checkConnection()).toMatchObject({
      kind: 'failed',
      stage: 'repo',
      failure: { kind: 'http', httpStatus: 429 },
    })
  })

  it('default_branch が null でも、ブランチ main でツリーを読んで ok', async () => {
    const fn = stub(withProject(() => res(200, []), { default_branch: null, empty_repo: false }))
    expect(await gl().checkConnection()).toEqual({ kind: 'ok' })
    expect(String(fn.mock.calls[1][0])).toContain('ref=main&')
  })
})

describe('GitLab: 文字種・URL の組み立て', () => {
  it('日本語・# ・+ ・% を含むパスは 1 段にエンコードされ、そのまま読める', async () => {
    const env = makeEnv('gitlab')
    const path = '.agasteer/notes/日本語/ノート #1+2 %.md'
    env.fake.seed([{ [path]: 'こんにちは' }])
    expect(await env.remote.readFileAtHead(path)).toEqual({ kind: 'ok', text: 'こんにちは' })
    const fileCall = env.calls.find((c) => c.url.includes('/repository/files/'))!
    expect(fileCall.url).toContain(`/repository/files/${encodeURIComponent(path)}/raw?ref=main`)
  })

  it('ブランチ名 feature/日本語#1 は 1 段にエンコードされる', async () => {
    const fn = stub(() => res(200, { commit: { id: sha40(1) } }))
    await gl().getHead('feature/日本語#1')
    expect(String(fn.mock.calls[0][0])).toBe(
      `${PROJ}/repository/branches/${encodeURIComponent('feature/日本語#1')}`
    )
  })

  it.each([
    ['solo', 'https://gitlab.com/api/v4/projects/solo'],
    ['g/p', PROJ],
    ['a/b/c/d', 'https://gitlab.com/api/v4/projects/a%2Fb%2Fc%2Fd'],
  ])('projectPath %s は %s', async (projectPath, url) => {
    const fn = stub(() => res(200, PROJECT_OK))
    await new GitLabRemote({ projectPath, token: SECRET }).getRepoInfo()
    expect(String(fn.mock.calls[0][0])).toBe(url)
  })

  it('".." を含むパスは、エンコードされたまま 1 段として送られる（正規化・拒否はしない現挙動の固定）', async () => {
    const fn = stub(withProject(() => res(404, {})))
    await gl().readFileAtHead('../../secret.md')
    expect(String(fn.mock.calls[1][0])).toBe(
      `${PROJ}/repository/files/..%2F..%2Fsecret.md/raw?ref=main`
    )
  })
})

describe('GitLab: 中断・キャッシュ・並行', () => {
  const abortAware: Handler = (_url, init) => {
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
    return res(200, PROJECT_OK)
  }

  it('readFileAtHead の 2 リクエストは cache:no-store で、ヘッダは PRIVATE-TOKEN だけ', async () => {
    const env = makeEnv('gitlab')
    env.fake.seed([FILES])
    await env.remote.readFileAtHead('README.md')
    expect(env.calls).toHaveLength(2)
    for (const c of env.calls) {
      expect(c.cache).toBe('no-store')
      expect(c.headers).toEqual({ 'private-token': TOKEN })
    }
  })

  it('signal は getHead のブランチ 404 のあとのプロジェクトの取得にも渡る', async () => {
    const ctrl = new AbortController()
    const fn = stub((url) => (url === PROJ ? res(200, PROJECT_OK) : res(404, {})))
    await gl().getHead('main', { signal: ctrl.signal })
    expect(fn.mock.calls).toHaveLength(2)
    for (const [, init] of fn.mock.calls) expect(init?.signal).toBe(ctrl.signal)
  })

  it('signal は readTree の 2 ページ目以降にも渡る', async () => {
    const ctrl = new AbortController()
    let i = 0
    const fn = stub(() => {
      i++
      return i < 3
        ? res(200, [treeItem(i)], { Link: `<${PROJ}/repository/tree?page_token=${i}>; rel="next"` })
        : res(200, [treeItem(i)])
    })
    await gl().readTree('c', { purpose: 'pull', signal: ctrl.signal })
    expect(fn.mock.calls).toHaveLength(3)
    for (const [, init] of fn.mock.calls) expect(init?.signal).toBe(ctrl.signal)
  })

  it('signal は checkConnection のツリーにも渡る', async () => {
    const ctrl = new AbortController()
    const fn = stub(withProject(() => res(200, [])))
    await gl().checkConnection({ signal: ctrl.signal })
    expect(fn.mock.calls).toHaveLength(2)
    for (const [, init] of fn.mock.calls) expect(init?.signal).toBe(ctrl.signal)
  })

  it('中断済みの signal は AbortError で reject され、失敗オブジェクトに畳まれない', async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    stub(abortAware)
    const o = { signal: ctrl.signal }
    await expect(gl().getRepoInfo(o)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(gl().getHead('main', o)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(gl().readTree('c', { purpose: 'pull', ...o })).rejects.toMatchObject({
      name: 'AbortError',
    })
    await expect(gl().readBlob('b', o)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(gl().getCommitInfo('c', o)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(gl().checkConnection(o)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('readTree は purpose を URL に漏らさず、ref にコミット SHA を使う', async () => {
    const env = makeEnv('gitlab')
    const [c] = env.fake.seed([FILES])
    for (const purpose of ['pull', 'push', 'compare'] as const) {
      env.calls.length = 0
      await env.remote.readTree(c, { purpose })
      expect(env.calls[0].url).not.toMatch(/purpose|compare/)
      expect(env.calls[0].url).toContain(`ref=${c}&`)
    }
  })

  it('getRepoInfo を 2 回呼ぶと、isEmpty は 2 回目の値に更新される', async () => {
    const env = makeEnv('gitlab')
    expect(await env.remote.getRepoInfo()).toMatchObject({ isEmpty: true })
    env.fake.seed([FILES])
    expect(await env.remote.getRepoInfo()).toMatchObject({ isEmpty: false })
  })

  it('Promise.all([getRepoInfo, getHead]) は、単独で呼んだときと同じ結果', async () => {
    const env = makeEnv('gitlab')
    const [c] = env.fake.seed([FILES])
    const [info, head] = await Promise.all([env.remote.getRepoInfo(), env.remote.getHead('main')])
    expect(info).toEqual({ kind: 'ok', branch: 'main', isEmpty: false })
    expect(head).toEqual({ kind: 'ok', commitSha: c })
  })

  it('空のリポジトリでの Promise.all([getRepoInfo, getHead]) も、単独と同じ（info は空・head は empty）', async () => {
    const env = makeEnv('gitlab')
    const [info, head] = await Promise.all([env.remote.getRepoInfo(), env.remote.getHead('main')])
    expect(info).toEqual({ kind: 'ok', branch: 'main', isEmpty: true })
    expect(head).toEqual({ kind: 'empty' })
  })

  it('checkConnection の連続実行・並行実行は、単独と同じ結果', async () => {
    const env = makeEnv('gitlab')
    env.fake.seed([FILES])
    const single = await env.remote.checkConnection()
    const serial = [await env.remote.checkConnection(), await env.remote.checkConnection()]
    const parallel = await Promise.all([env.remote.checkConnection(), env.remote.checkConnection()])
    for (const r of [...serial, ...parallel]) expect(r).toEqual(single)
  })
})

describe('GitLab: トークン・権限名を外へ漏らさない', () => {
  const scope = {
    error: 'insufficient_granular_scope',
    error_description: 'Access denied: requires [Repository: Read].',
  }
  const responses: [string, () => Response][] = [
    ['403 scope', () => res(403, scope)],
    ['401', () => res(401, { message: '401 Unauthorized' })],
    ['429', () => res(429, 'Rate limit exceeded')],
    ['502 HTML', () => res(502, '<html>Bad Gateway</html>')],
    ['200 壊れた本文', () => res(200, 'not json')],
    ['200 配列でないツリー', () => res(200, { not: 'array' })],
  ]

  it.each(responses)(
    '%s: どの経路の結果にも、トークン・PRIVATE-TOKEN・権限名が入らず、ログにも出ない',
    async (_n, make) => {
      const spies = (['error', 'warn', 'log'] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation(() => {})
      )
      stub(withProject(make))
      const r = gl()
      const results: unknown[] = [
        await r.getHead('main'),
        await r.readTree(sha40(1), { purpose: 'pull' }),
        await r.readBlob(sha40(1)),
        await r.readFileAtCommit('c', { path: 'a.md', sha: sha40(1) }),
        await r.readFileAtHead('a.md'),
        await r.getCommitInfo('c'),
        await r.verifyHead('main'),
        await r.checkConnection(),
      ]
      const logged = spies.flatMap((s) =>
        s.mock.calls.flat().map((a) => String(a) + JSON.stringify(a))
      )
      spies.forEach((s) => s.mockRestore())
      for (const text of [JSON.stringify(results), logged.join('\n')]) {
        expect(text).not.toContain(SECRET)
        expect(text).not.toContain('PRIVATE-TOKEN')
        expect(text).not.toContain('Repository: Read')
      }
    }
  )
})
