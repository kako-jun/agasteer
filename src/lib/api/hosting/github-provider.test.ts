import { afterEach, describe, expect, it, vi } from 'vitest'
import { GitHubProvider } from './github-provider'
import { createHostingProvider } from './index'

const AUTH = { Authorization: 'Bearer tok' }
const AUTH_JSON = { ...AUTH, 'Content-Type': 'application/json' }
const API = 'https://api.github.com'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('GitHubProvider（#360: 従来と同じ URL・ヘッダのリクエストを組み立てる）', () => {
  const p = new GitHubProvider('tok')

  it('authHeaders は Bearer トークンのみ', () => {
    expect(p.authHeaders()).toEqual(AUTH)
    expect(p.id).toBe('github')
  })

  it('createHostingProvider は GitHub 実装を返す', () => {
    const provider = createHostingProvider({ token: 'tok' })
    expect(provider).toBeInstanceOf(GitHubProvider)
    expect(provider.getUser().init.headers).toEqual(AUTH)
  })

  describe('GET 系', () => {
    it('getUser / getRepo', () => {
      expect(p.getUser({ cache: 'no-store' })).toEqual({
        url: `${API}/user`,
        init: { headers: AUTH, cache: 'no-store' },
      })
      expect(p.getRepo('o/r', { cache: 'no-store' })).toEqual({
        url: `${API}/repos/o/r`,
        init: { headers: AUTH, cache: 'no-store' },
      })
    })

    it('getRef は heads/<branch> を読む', () => {
      expect(p.getRef('o/r', 'main', { cache: 'no-store' })).toEqual({
        url: `${API}/repos/o/r/git/ref/heads/main`,
        init: { headers: AUTH, cache: 'no-store' },
      })
    })

    it('getCommit / getBlob', () => {
      expect(p.getCommit('o/r', 'abc').url).toBe(`${API}/repos/o/r/git/commits/abc`)
      expect(p.getBlob('o/r', 'def').url).toBe(`${API}/repos/o/r/git/blobs/def`)
    })

    it('getTree は recursive 指定のときだけ ?recursive=1 を付ける', () => {
      expect(p.getTree('o/r', 'abc', { recursive: true }).url).toBe(
        `${API}/repos/o/r/git/trees/abc?recursive=1`
      )
      expect(p.getTree('o/r', 'HEAD').url).toBe(`${API}/repos/o/r/git/trees/HEAD`)
    })

    it('contentType 指定で GET にも Content-Type を付ける（Push の共有ヘッダ互換）', () => {
      expect(p.getRepo('o/r', { contentType: true }).init.headers).toEqual(AUTH_JSON)
    })

    it('signal は渡したときだけ init に入る', () => {
      const signal = new AbortController().signal
      expect(p.getRepo('o/r', { signal }).init.signal).toBe(signal)
      expect('signal' in p.getRepo('o/r').init).toBe(false)
    })
  })

  describe('extras の伝播', () => {
    const signal = new AbortController().signal

    it('getUser: contentType 付きで Content-Type も付く', () => {
      expect(p.getUser({ contentType: true, cache: 'no-store' })).toEqual({
        url: `${API}/user`,
        init: { headers: AUTH_JSON, cache: 'no-store' },
      })
    })

    it('getBlob / getCommit: cache・contentType が init に入る', () => {
      const extras = { cache: 'no-store' as const, contentType: true }
      expect(p.getBlob('o/r', 'def', extras).init).toEqual({
        headers: AUTH_JSON,
        cache: 'no-store',
      })
      expect(p.getCommit('o/r', 'abc', extras).init).toEqual({
        headers: AUTH_JSON,
        cache: 'no-store',
      })
    })

    it('getTree: extras（cache・signal・contentType）が init に入る', () => {
      expect(
        p.getTree(
          'o/r',
          'abc',
          { recursive: true },
          { cache: 'no-store', signal, contentType: true }
        )
      ).toEqual({
        url: `${API}/repos/o/r/git/trees/abc?recursive=1`,
        init: { headers: AUTH_JSON, cache: 'no-store', signal },
      })
    })

    it('putContents: cache と signal が init に入る', () => {
      expect(p.putContents('o/r', 'p', '{}', { cache: 'no-store', signal })).toEqual({
        url: `${API}/repos/o/r/contents/p`,
        init: { method: 'PUT', headers: AUTH_JSON, body: '{}', cache: 'no-store', signal },
      })
    })
  })

  describe('getContents', () => {
    it('既定はパスをそのまま連結し、クエリ・Accept なし', () => {
      expect(p.getContents('o/r', 'notes/a.md')).toEqual({
        url: `${API}/repos/o/r/contents/notes/a.md`,
        init: { headers: AUTH },
      })
    })

    it('cacheBust + ref は ?t=<ms>&ref=<encoded>、raw は Accept: raw', () => {
      vi.useFakeTimers()
      vi.setSystemTime(1700000000000)
      expect(p.getContents('o/r', 'p', { cacheBust: true, raw: true, ref: 'a/b' })).toEqual({
        url: `${API}/repos/o/r/contents/p?t=1700000000000&ref=a%2Fb`,
        init: { headers: { ...AUTH, Accept: 'application/vnd.github.raw' } },
      })
    })

    it('encodePath はパス全体を encodeURIComponent する（メディア用）', () => {
      expect(p.getContents('o/r', 'a b/c.png', { encodePath: true }).url).toBe(
        `${API}/repos/o/r/contents/a%20b%2Fc.png`
      )
    })

    it('accept は raw より優先される', () => {
      const req = p.getContents('o/r', 'p', {
        raw: true,
        accept: 'application/vnd.github.object+json',
      })
      expect(req.init.headers).toEqual({ ...AUTH, Accept: 'application/vnd.github.object+json' })
    })
  })

  describe('書き込み系（常に Content-Type: application/json）', () => {
    it('createTree / createCommit', () => {
      expect(p.createTree('o/r', '{"tree":[]}')).toEqual({
        url: `${API}/repos/o/r/git/trees`,
        init: { method: 'POST', headers: AUTH_JSON, body: '{"tree":[]}' },
      })
      expect(p.createCommit('o/r', '{}')).toEqual({
        url: `${API}/repos/o/r/git/commits`,
        init: { method: 'POST', headers: AUTH_JSON, body: '{}' },
      })
    })

    it('updateRef は PATCH refs/heads/<branch>', () => {
      expect(p.updateRef('o/r', 'main', '{"sha":"x","force":true}')).toEqual({
        url: `${API}/repos/o/r/git/refs/heads/main`,
        init: { method: 'PATCH', headers: AUTH_JSON, body: '{"sha":"x","force":true}' },
      })
    })

    it('createUserRepo は POST /user/repos', () => {
      expect(p.createUserRepo('{}')).toEqual({
        url: `${API}/user/repos`,
        init: { method: 'POST', headers: AUTH_JSON, body: '{}' },
      })
    })

    it('putContents / deleteContents', () => {
      expect(p.putContents('o/r', '.gitkeep', '{}')).toEqual({
        url: `${API}/repos/o/r/contents/.gitkeep`,
        init: { method: 'PUT', headers: AUTH_JSON, body: '{}' },
      })
      expect(p.deleteContents('o/r', 'a b.png', '{}', { encodePath: true })).toEqual({
        url: `${API}/repos/o/r/contents/a%20b.png`,
        init: { method: 'DELETE', headers: AUTH_JSON, body: '{}' },
      })
    })
  })
})

describe('provider 経由の呼び出しが従来と同じ fetch 引数になる（fetch モック。Push/Pull 系は既存の characterization テストが固定）', () => {
  it('recordRefVerification: ref を読み直す URL・ヘッダが従来どおり', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ object: { sha: 'abc' } }),
    })
    vi.stubGlobal('fetch', fetchMock)
    const { recordRefVerification } = await import('../../diagnostics/ref-verify')

    await recordRefVerification({ repoName: 'o/r', token: 'tok' }, 'main', 'abc')

    expect(fetchMock.mock.calls).toEqual([
      [`${API}/repos/o/r/git/ref/heads/main`, { headers: AUTH, cache: 'no-store' }],
    ])
  })
})
