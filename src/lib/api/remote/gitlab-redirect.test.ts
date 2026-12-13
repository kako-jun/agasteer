/**
 * GitLab の通信はリダイレクトを追わない（#383 PR 11b。設計書 §4.12）
 *
 * fetch はオリジンをまたぐリダイレクトで `Authorization` は外すが、`PRIVATE-TOKEN` のような独自ヘッダは
 * そのまま送る。追うとトークンが別ホストへ渡りうるので、GitLab へのリクエストはどれも `redirect: 'error'` を付ける
 * （同期の読み取り `gitlabGet`・Push の送信 `sendCommit`・メディアの全操作）。GitHub の通信には付けない
 * （GitHub の挙動は変えない。通信ゴールデンが別に固定する）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../diagnostics/record', () => ({ recordDiag: vi.fn() }))

import { gitlabGet } from './gitlab-http'
import { GitLabRemote } from './gitlab-remote'
import { GitLabMedia } from './gitlab-media'
import { GithubMediaFiles } from './github-media'
import { createHostingProvider } from '../hosting'

const H0 = 'a'.repeat(40)

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function initsOf(fn: ReturnType<typeof vi.fn>): RequestInit[] {
  return fn.mock.calls.map((c) => (c[1] ?? {}) as RequestInit)
}

describe("GitLab の通信は redirect: 'error'", () => {
  it('同期の読み取り gitlabGet', async () => {
    const fn = vi.fn(async () => json(200, {}))
    vi.stubGlobal('fetch', fn)
    await gitlabGet({ projectUrl: 'https://gitlab.com/api/v4/projects/g%2Fp', token: 't' }, 'u', {
      cache: 'no-store',
    })
    expect(initsOf(fn)[0].redirect).toBe('error')
  })

  it('Push（照合値・読み直しの GET と Commits API の POST）', async () => {
    const fn = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json(201, { id: 'b'.repeat(40), parent_ids: [H0] })
      if (url.includes('/repository/branches/')) return json(200, { commit: { id: H0 } })
      return json(200, { last_commit_id: H0 })
    })
    vi.stubGlobal('fetch', fn)
    await new GitLabRemote({ projectPath: 'g/p', token: 'secret' }).commitTree({
      branch: 'main',
      baseCommitSha: H0,
      baseEntries: [
        { path: '.agasteer/notes/a.md', mode: '100644', type: 'blob', sha: 'c'.repeat(40) },
      ],
      entries: [{ path: '.agasteer/notes/a.md', mode: '100644', type: 'blob', content: 'v2' }],
      startedAt: 0,
    })
    const inits = initsOf(fn)
    expect(inits.some((i) => i.method === 'POST')).toBe(true)
    expect(inits.length).toBeGreaterThan(1)
    for (const init of inits) expect(init.redirect).toBe('error')
  })

  it('メディアの全操作（確保・存在確認・アップロード・削除・一覧・取得・容量）', async () => {
    const fn = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'HEAD') return new Response(null, { status: 404 })
      if (init?.method === 'POST') return json(201, { id: 'c1' })
      if (url.includes('/repository/tree')) return json(200, [])
      if (url.includes('/raw')) return new Response(new Uint8Array([1]), { status: 200 })
      return json(200, {
        default_branch: 'main',
        path_with_namespace: 'g/p-media',
        statistics: { repository_size: 1 },
      })
    })
    vi.stubGlobal('fetch', fn)
    const media = new GitLabMedia('g/p', 'glpat-x')
    const file = { repoPath: media.repoPath, path: 'a.png' }
    await media.ensureRepo(media.repoPath)
    await media.exists(file)
    await media.upload(file, { fileName: 'a.png', data: new Uint8Array([1]).buffer })
    await media.remove(file)
    await media.list(media.repoPath)
    await media.fetchFile(file)
    await media.readRepositorySize()
    const inits = initsOf(fn)
    expect(new Set(inits.map((i) => i.method))).toEqual(new Set(['GET', 'HEAD', 'POST']))
    for (const init of inits) expect(init.redirect).toBe('error')
  })
})

describe('トークンの有効期限の読み取りの送り方（#384 PR 12b）', () => {
  it("self を GET・redirect: 'error'・no-store で、PRIVATE-TOKEN だけを付けて読む（URL にトークンを載せない）", async () => {
    const fn = vi.fn(async () => json(200, { expires_at: '2027-03-01' }))
    vi.stubGlobal('fetch', fn)
    const SECRET = 'glpat-SECRET'
    const expiry = await new GitLabRemote({ projectPath: 'g/p', token: SECRET }).readTokenExpiry({
      cache: 'no-store',
    })
    expect(expiry).toBe('2027-03-01')
    expect(fn).toHaveBeenCalledTimes(1)
    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://gitlab.com/api/v4/personal_access_tokens/self')
    expect(url).not.toContain(SECRET)
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('error')
    expect(init.cache).toBe('no-store')
    expect(init.headers).toEqual({ 'PRIVATE-TOKEN': SECRET })
  })
})

describe('GitHub の通信には付けない（挙動を変えない）', () => {
  it('GitHub のメディアの取得の init に redirect は無い', async () => {
    const fn = vi.fn(async () => new Response(new Uint8Array([1]), { status: 200 }))
    vi.stubGlobal('fetch', fn)
    const files = new GithubMediaFiles(createHostingProvider({ token: 'ghp-x' }))
    await files.fetchFile({ repoPath: 'o/r-media', path: 'a.png' })
    expect(fn).toHaveBeenCalled()
    for (const init of initsOf(fn)) expect('redirect' in init).toBe(false)
  })
})
