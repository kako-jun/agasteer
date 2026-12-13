/**
 * メディアの上の層（`api/media.ts`・`api/media-library.ts`）を、GitLab の通信まで通して確かめる（#383 PR 11b。設計書 §4.12）
 *
 * - URL のホストで同期先を選び、その同期先のトークンだけを、その同期先の API にだけ送る（E-2）。
 *   GitHub の設定で GitLab の URL を読む・GitLab の設定で GitHub の URL を読む、の両向き
 * - GitLab の偽リモート（`GitLabWire` の `media`）を通したアップロード・一覧・削除の通信の順
 * - 失敗の形が上の層の errorKind・pending・キャッシュ・コンソールにどう出るか
 *
 * 設定の同期先は `getSyncTarget` を差し替えて作る（URL の解析と切り離して、メディアの層だけを見る）。
 * `media/upload.ts`（uploadChain）と `remote/` のメディアの操作（確認済みのリポ・既定ブランチ）はモジュールの状態を
 * 持つので、毎回読み込み直す。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeSettings } from '../github/__tests__/fetch-mock'
import { buildRawMediaUrl } from '../media/naming'
import type { Settings } from '../../types'
import { FakeRemote } from './fake-remote/fake-remote'
import { createGitLabWire } from './fake-remote/gitlab-wire'
import { createGitHubMediaWire } from './fake-remote/github-media-wire'
import { normalizeHeaders } from './fake-remote/github-wire'

// ============================================
// media-storage の in-memory モック（remote-media-unsupported.test.ts と同型）
// ============================================

const mediaStore = vi.hoisted(() => {
  const pending = new Map<string, any>()
  const cache = new Map<string, any>()
  const fns = {
    putPendingMedia: vi.fn(async (item: any) => {
      pending.set(item.filename, item)
    }),
    getPendingMedia: vi.fn(async (filename: string) => pending.get(filename) ?? null),
    getAllPendingMedia: vi.fn(async () =>
      [...pending.values()].sort((a, b) => a.enqueuedAt - b.enqueuedAt)
    ),
    deletePendingMedia: vi.fn(async (filename: string) => {
      pending.delete(filename)
    }),
    getCachedMedia: vi.fn(async (url: string) => cache.get(url) ?? null),
    putCachedMedia: vi.fn(async (entry: any) => {
      cache.set(entry.url, entry)
    }),
    deleteCachedMedia: vi.fn(async (url: string) => {
      cache.delete(url)
    }),
    getAllCachedMediaMeta: vi.fn(async () =>
      [...cache.values()].map(({ url, size, lastAccessedAt }: any) => ({
        url,
        size,
        lastAccessedAt,
      }))
    ),
  }
  return { pending, cache, fns }
})

vi.mock('../../data/media-storage', () => mediaStore.fns)

// ============================================
// ヘルパー
// ============================================

const GL_API = 'https://gitlab.com/api/v4'
const FILE = '20261201-abcdef12-a.png'
const GITLAB_URL = `https://gitlab.com/g/sub/p-media/-/raw/main/${FILE}`
const GITHUB_URL = buildRawMediaUrl('owner/repo-media', FILE)
const BYTES = new Uint8Array([137, 80, 78, 71, 9, 8, 7])
const NOW = () => Date.UTC(2026, 11, 1)

interface Call {
  url: string
  method: string
  headers: Record<string, string>
  cache?: string
}

let calls: Call[]
let fetchFn: ReturnType<typeof vi.fn>

/** fetch を差し替え、呼び出しを記録してから handler に渡す */
function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  fetchFn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input)
    calls.push({
      url,
      method: (init.method ?? 'GET').toUpperCase(),
      headers: normalizeHeaders(init.headers),
      cache: init.cache,
    })
    return handler(url, init)
  })
  vi.stubGlobal('fetch', fetchFn)
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

/** 設定の同期先を差し替える（GitLab はまだ `parseSyncUrl` が認識しない） */
function mockSyncTarget(value: {
  provider: 'github' | 'gitlab' | null
  token: string
  repoName: string
}) {
  vi.doMock('../../sync/sync-target', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../sync/sync-target')>()),
    getSyncTarget: () => value,
  }))
}

function makeFile(name: string, bytes: Uint8Array): File {
  return new File([bytes as BlobPart], name, { type: 'image/png' })
}

function seedPending(filename: string, url: string) {
  mediaStore.pending.set(filename, {
    filename,
    url,
    data: BYTES.slice().buffer,
    size: BYTES.length,
    mimeType: 'image/png',
    enqueuedAt: 1,
  })
}

/** fire-and-forget（resolveMedia のキャッシュ書き込み）を流しきる */
async function flushAsync(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve))
}

function allHeaderValues(): string[] {
  return calls.flatMap((c) => Object.values(c.headers))
}

beforeEach(() => {
  vi.resetModules()
  calls = []
  mediaStore.pending.clear()
  mediaStore.cache.clear()
  for (const fn of Object.values(mediaStore.fns)) fn.mockClear()
  stubFetch(() => {
    throw new Error('fetch must not be called')
  })
  vi.stubGlobal('navigator', { onLine: true })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.doUnmock('../../sync/sync-target')
  vi.doUnmock('../remote/media-remote')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function expectSilent() {
  expect(console.error).not.toHaveBeenCalled()
  expect(console.warn).not.toHaveBeenCalled()
}

// ============================================
// URL のホストで同期先とトークンを選ぶ（E-2）
// ============================================

describe('GitHub の設定で、ノートに残った GitLab の URL を読む', () => {
  const settings = makeSettings({ token: 'ghp-x', gitlabToken: 'glpat-y' })

  it('通信は GitLab のプロジェクトと files/raw の 2 本だけ。gitlabToken を PRIVATE-TOKEN で送り、GitHub のトークンは出さない', async () => {
    stubFetch((url) => {
      if (url === `${GL_API}/projects/g%2Fsub%2Fp-media`) {
        return json(200, { default_branch: 'main', path_with_namespace: 'g/sub/p-media' })
      }
      return new Response(BYTES.slice(), { status: 200 })
    })
    const media = await import('../media')
    const res = await media.fetchMedia(GITLAB_URL, settings)
    expect(res.ok).toBe(true)
    expect(res.ok && new Uint8Array(res.data)).toEqual(BYTES)
    expect(calls.map((c) => [c.method, c.url, c.cache])).toEqual([
      ['GET', `${GL_API}/projects/g%2Fsub%2Fp-media`, 'no-store'],
      [
        'GET',
        `${GL_API}/projects/g%2Fsub%2Fp-media/repository/files/${FILE}/raw?ref=main`,
        undefined,
      ],
    ])
    for (const c of calls) {
      expect(c.headers['private-token']).toBe('glpat-y')
      expect(c.headers.authorization).toBeUndefined()
    }
    expect(allHeaderValues().some((v) => v.includes('ghp-x'))).toBe(false)
    expect(calls.some((c) => c.url.includes('api.github.com'))).toBe(false)
  })

  it('resolveMedia は取れた本文をこの URL のキーでキャッシュに載せる', async () => {
    stubFetch((url) =>
      url.endsWith('/raw?ref=main')
        ? new Response(BYTES.slice(), { status: 200 })
        : json(200, { default_branch: 'main' })
    )
    const media = await import('../media')
    const res = await media.resolveMedia(GITLAB_URL, settings)
    expect(res.ok).toBe(true)
    await flushAsync()
    expect([...mediaStore.cache.keys()]).toEqual([GITLAB_URL])
    expect(new Uint8Array(mediaStore.cache.get(GITLAB_URL).data)).toEqual(BYTES)
  })

  it('GitHub だけの利用者（gitlabToken なし）は not_configured（invalid_url でない）。通信もキャッシュもせず、静か', async () => {
    const githubOnly = makeSettings({ token: 'ghp-x' })
    const media = await import('../media')
    const notConfigured = { ok: false, errorKind: 'not_configured' }
    expect(await media.fetchMedia(GITLAB_URL, githubOnly)).toEqual(notConfigured)
    expect(await media.resolveMedia(GITLAB_URL, githubOnly)).toEqual(notConfigured)
    await flushAsync()
    expect(fetchFn).not.toHaveBeenCalled()
    expect(mediaStore.fns.putCachedMedia).not.toHaveBeenCalled()
    expect(mediaStore.cache.size).toBe(0)
    expectSilent()
  })
})

describe('GitLab の設定で、ノートに残った GitHub の URL を読む', () => {
  beforeEach(() => {
    mockSyncTarget({ provider: 'gitlab', token: 'glpat-y', repoName: 'g/p' })
  })

  it('settings.token が空なら not_configured で通信しない', async () => {
    const media = await import('../media')
    const settings = makeSettings({ token: '', gitlabToken: 'glpat-y' })
    expect(await media.fetchMedia(GITHUB_URL, settings)).toEqual({
      ok: false,
      errorKind: 'not_configured',
    })
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })

  it('settings.token があれば api.github.com にだけ GitHub のトークンを送り、glpat はどこにも出さない', async () => {
    stubFetch(() => new Response(BYTES.slice(), { status: 200 }))
    const media = await import('../media')
    const settings = makeSettings({ token: 'ghp-x', gitlabToken: 'glpat-y' })
    const res = await media.fetchMedia(GITHUB_URL, settings)
    expect(res.ok).toBe(true)
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) {
      expect(new URL(c.url).host).toBe('api.github.com')
      expect(c.headers.authorization).toContain('ghp-x')
    }
    expect(allHeaderValues().some((v) => v.includes('glpat-y'))).toBe(false)
  })
})

describe('hasMediaToken（URL の同期先のトークンがあるか）', () => {
  it.each([
    ['github', { token: 'ghp', gitlabToken: '' }, true],
    ['github', { token: '', gitlabToken: 'glpat' }, false],
    ['gitlab', { token: 'ghp', gitlabToken: '' }, false],
    ['gitlab', { token: '', gitlabToken: 'glpat' }, true],
  ] as const)('%s × %o → %s', async (provider, tokens, expected) => {
    const media = await import('../media')
    expect(media.hasMediaToken(makeSettings(tokens), provider)).toBe(expected)
  })
})

describe('readMediaRepositorySize', () => {
  it('未設定なら null で、窓口を作らない', async () => {
    const createMediaRemote = vi.fn()
    vi.doMock('../remote/media-remote', () => ({ createMediaRemote }))
    const library = await import('../media-library')
    expect(await library.readMediaRepositorySize(makeSettings({ token: '' }))).toBeNull()
    expect(createMediaRemote).not.toHaveBeenCalled()
  })

  it('GitHub は null で、通信しない', async () => {
    const library = await import('../media-library')
    expect(await library.readMediaRepositorySize(makeSettings())).toBeNull()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('窓口が reject したら null で、warn を 1 回残す', async () => {
    vi.doMock('../remote/media-remote', () => ({
      createMediaRemote: () => ({
        readRepositorySize: () => Promise.reject(new Error('boom')),
      }),
    }))
    const library = await import('../media-library')
    expect(await library.readMediaRepositorySize(makeSettings())).toBeNull()
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(console.error).not.toHaveBeenCalled()
  })
})

// ============================================
// GitLab の偽リモートを通した上の層の流れ
// ============================================

describe('GitLab の設定で、上の層からアップロード・一覧・削除（偽リモート）', () => {
  const settings = makeSettings({ token: '', gitlabToken: 'glpat-y', repoName: 'g/sub/p' })

  function gitlabWire(mediaExists: boolean) {
    mockSyncTarget({ provider: 'gitlab', token: 'glpat-y', repoName: 'g/sub/p' })
    const notes = new FakeRemote({ now: NOW, tokens: ['glpat-y'] })
    notes.initialCommit(
      notes.defaultBranch,
      [{ path: 'README.md', content: new TextEncoder().encode('# notes\n') }],
      'Initial commit'
    )
    const mediaRemote = new FakeRemote({ now: NOW, tokens: ['glpat-y'] })
    if (mediaExists) {
      mediaRemote.initialCommit(
        mediaRemote.defaultBranch,
        [{ path: 'README.md', content: new TextEncoder().encode('# media\n') }],
        'Initial commit'
      )
    } else {
      mediaRemote.setRepoExists(false)
    }
    const wire = createGitLabWire({
      remote: notes,
      project: 'g/sub/p',
      media: { remote: mediaRemote },
    })
    vi.stubGlobal('fetch', wire.fetch)
    return { wire, mediaRemote }
  }

  function expectGitLabOnly(wireCalls: { url: string; headers: Record<string, string> }[]) {
    for (const c of wireCalls) {
      expect(c.url.startsWith(`${GL_API}/`)).toBe(true)
      expect(c.headers['private-token']).toBe('glpat-y')
      expect(c.headers.authorization).toBeUndefined()
    }
  }

  it('アップロード: URL は GitLab の形。確保（作成）→ 存在確認 → コミットの順で、畳み込み・後の確かめはしない', async () => {
    const { wire, mediaRemote } = gitlabWire(false)
    const media = await import('../media')
    const res = await media.uploadMedia(makeFile('a.png', BYTES), settings)
    if (!res.ok) throw new Error(`unexpected: ${JSON.stringify(res)}`)
    expect(res.url).toMatch(
      /^https:\/\/gitlab\.com\/g\/sub\/p-media\/-\/raw\/main\/\d{8}-[0-9a-f]{8}-a\.png$/
    )
    expect(await res.uploadDone).toBe(true)
    const fileName = res.url.slice(res.url.lastIndexOf('/') + 1)
    const media404 = `${GL_API}/projects/g%2Fsub%2Fp-media`
    expect(wire.calls.map((c) => [c.method, c.url, c.status])).toEqual([
      ['GET', media404, 404],
      ['GET', `${GL_API}/projects/g%2Fsub%2Fp`, 200],
      ['POST', `${GL_API}/projects`, 201],
      ['HEAD', `${media404}/repository/files/${fileName}?ref=main`, 404],
      ['POST', `${media404}/repository/commits`, 201],
    ])
    expect((wire.calls[4].body as { actions: { action: string }[] }).actions[0].action).toBe(
      'create'
    )
    expectGitLabOnly(wire.calls)
    expect(mediaRemote.files().has(fileName)).toBe(true)
    expect(mediaStore.pending.size).toBe(0)
    expect(mediaStore.cache.has(res.url)).toBe(true)
    expectSilent()
  })

  it('一覧と削除: rawUrl は GitLab の形・size は null・README は除く。削除は delete のコミット 1 本だけ', async () => {
    const { wire, mediaRemote } = gitlabWire(true)
    mediaRemote.putFile(FILE, BYTES, 'seed')
    const library = await import('../media-library')

    const listed = await library.listMediaAssets(settings)
    expect(listed).toEqual({
      ok: true,
      assets: [
        {
          name: FILE,
          path: FILE,
          size: null,
          sha: mediaRemote.files().get(FILE)!.sha,
          rawUrl: GITLAB_URL,
        },
      ],
      truncated: false,
    })

    mediaStore.cache.set(GITLAB_URL, { url: GITLAB_URL, data: BYTES.buffer, size: BYTES.length })
    seedPending(FILE, GITLAB_URL)
    wire.resetCalls()
    expect(await library.deleteMediaAsset(settings, FILE, 'bogus-sha')).toEqual({ ok: true })
    expect(wire.calls.map((c) => [c.method, c.url, c.status])).toEqual([
      ['POST', `${GL_API}/projects/g%2Fsub%2Fp-media/repository/commits`, 201],
    ])
    expect(wire.calls[0].body).toMatchObject({ actions: [{ action: 'delete', file_path: FILE }] })
    expectGitLabOnly(wire.calls)
    expect(mediaRemote.files().has(FILE)).toBe(false)
    expect(mediaStore.cache.size).toBe(0)
    expect(mediaStore.pending.size).toBe(0)
    expectSilent()
  })
})

// ============================================
// 失敗の形が上の層にどう出るか
// ============================================

describe('GitLab の失敗の形と上の層', () => {
  const settings = makeSettings({ token: 'ghp-x', gitlabToken: 'glpat-y' })
  const target = { provider: 'gitlab' as const, repoPath: 'g/sub/p-media' }

  it.each([404, 500])(
    '確保でノートのプロジェクトの GET が %d なら repo_unavailable とそのステータス（作らない）',
    async (status) => {
      stubFetch((url) => (url.endsWith('g%2Fsub%2Fp-media') ? json(404, {}) : json(status, {})))
      const media = await import('../media')
      expect(await media.ensureMediaRepo(settings, target)).toEqual({
        ok: false,
        errorKind: 'repo_unavailable',
        httpStatus: status,
      })
      expect(calls.some((c) => c.method === 'POST')).toBe(false)
    }
  )

  it('コミットが 500・続く存在確認が通信の例外なら uploadDone は false、pending に残り、warn を残す', async () => {
    mockSyncTarget({ provider: 'gitlab', token: 'glpat-y', repoName: 'g/sub/p' })
    let heads = 0
    stubFetch((url, init) => {
      if (init.method === 'POST') return json(500, {})
      if (init.method === 'HEAD') {
        heads++
        if (heads === 1) return new Response(null, { status: 404 })
        throw new TypeError('Failed to fetch')
      }
      return json(200, { default_branch: 'main', path_with_namespace: 'g/sub/p-media' })
    })
    const media = await import('../media')
    const res = await media.uploadMedia(makeFile('a.png', BYTES), {
      ...settings,
      repoName: 'g/sub/p',
    } as Settings)
    if (!res.ok) throw new Error('expected ok')
    expect(await res.uploadDone).toBe(false)
    expect(mediaStore.pending.size).toBe(1)
    expect(mediaStore.cache.size).toBe(0)
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('Media upload failed'),
      expect.any(TypeError)
    )
  })

  it('削除が 400 なら fetch_failed と 400。存在確認で確かめ直さず、ローカルの後始末もしない', async () => {
    mockSyncTarget({ provider: 'gitlab', token: 'glpat-y', repoName: 'g/sub/p' })
    stubFetch((url, init) =>
      init.method === 'POST' ? json(400, {}) : json(200, { default_branch: 'main' })
    )
    mediaStore.cache.set(GITLAB_URL, { url: GITLAB_URL, data: BYTES.buffer, size: BYTES.length })
    seedPending(FILE, GITLAB_URL)
    const library = await import('../media-library')
    expect(await library.deleteMediaAsset(settings, FILE, 'sha')).toEqual({
      ok: false,
      errorKind: 'fetch_failed',
      httpStatus: 400,
    })
    expect(calls.some((c) => c.method === 'HEAD')).toBe(false)
    expect(mediaStore.fns.deleteCachedMedia).not.toHaveBeenCalled()
    expect(mediaStore.fns.deletePendingMedia).not.toHaveBeenCalled()
    expect(mediaStore.cache.size).toBe(1)
    expect(mediaStore.pending.size).toBe(1)
  })
})

// ============================================
// 設定は GitLab・保留の URL は GitHub（リトライ）
// ============================================

describe('設定は GitLab、保留の URL は GitHub（retryPendingUploads）', () => {
  beforeEach(() => {
    mockSyncTarget({ provider: 'gitlab', token: 'glpat-y', repoName: 'g/p' })
  })

  it('settings.token が無ければ {attempted: 1, uploaded: 0}。pending に残り、通信しない', async () => {
    seedPending(FILE, GITHUB_URL)
    const media = await import('../media')
    const settings = makeSettings({ token: '', gitlabToken: 'glpat-y' })
    expect(await media.retryPendingUploads(settings)).toEqual({ attempted: 1, uploaded: 0 })
    expect(mediaStore.pending.size).toBe(1)
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })

  it('settings.token があれば GitHub にだけ GitHub のトークンを送って置き、pending から消える。glpat は出ない', async () => {
    const remote = new FakeRemote({ now: NOW, tokens: ['ghp-x'] })
    remote.initialCommit(
      remote.defaultBranch,
      [{ path: 'README.md', content: new TextEncoder().encode('# media\n') }],
      'Initial commit'
    )
    const wire = createGitHubMediaWire({ remote, repo: 'owner/repo-media' })
    vi.stubGlobal('fetch', wire.fetch)
    seedPending(FILE, GITHUB_URL)
    const media = await import('../media')
    const settings = makeSettings({ token: 'ghp-x', gitlabToken: 'glpat-y' })
    expect(await media.retryPendingUploads(settings)).toEqual({ attempted: 1, uploaded: 1 })
    expect(mediaStore.pending.size).toBe(0)
    expect(remote.files().has(FILE)).toBe(true)
    expect(wire.calls.length).toBeGreaterThan(0)
    for (const c of wire.calls) {
      expect(new URL(c.url).host).toBe('api.github.com')
      expect(c.headers.authorization).toContain('ghp-x')
      expect(Object.values(c.headers).some((v) => v.includes('glpat-y'))).toBe(false)
    }
  })
})

// ============================================
// 同期先の判定を本物の getSyncTarget で（#384。PR 12a から gitlab.com を認識する）
// ============================================

describe('本物の getSyncTarget で、上の層を通す（#384）', () => {
  it('GitLab の URL を保存した設定でアップロードすると、URL は {プロジェクト}-media の raw の形', async () => {
    const notes = new FakeRemote({ now: NOW, tokens: ['glpat-y'] })
    notes.initialCommit(
      notes.defaultBranch,
      [{ path: 'README.md', content: new TextEncoder().encode('# notes\n') }],
      'Initial commit'
    )
    const mediaRemote = new FakeRemote({ now: NOW, tokens: ['glpat-y'] })
    mediaRemote.initialCommit(
      mediaRemote.defaultBranch,
      [{ path: 'README.md', content: new TextEncoder().encode('# media\n') }],
      'Initial commit'
    )
    const wire = createGitLabWire({ remote: notes, project: 'g/p', media: { remote: mediaRemote } })
    vi.stubGlobal('fetch', wire.fetch)
    const media = await import('../media')
    const settings = makeSettings({
      token: 'ghp-x',
      gitlabToken: 'glpat-y',
      repoName: 'https://gitlab.com/g/p',
    })
    const res = await media.uploadMedia(makeFile('a.png', BYTES), settings)
    if (!res.ok) throw new Error(`unexpected: ${JSON.stringify(res)}`)
    expect(res.url).toMatch(
      /^https:\/\/gitlab\.com\/g\/p-media\/-\/raw\/main\/\d{8}-[0-9a-f]{8}-a\.png$/
    )
    expect(await res.uploadDone).toBe(true)
    for (const c of wire.calls) {
      expect(c.url.startsWith(`${GL_API}/`)).toBe(true)
      expect(c.headers['private-token']).toBe('glpat-y')
      expect(c.headers.authorization).toBeUndefined()
    }
  })

  it('リポジトリ欄が未入力でも、GitHub のトークンがあれば GitHub のメディアを Bearer で表示する', async () => {
    stubFetch(() => new Response(BYTES.slice(), { status: 200 }))
    const media = await import('../media')
    const settings = makeSettings({ token: 'ghp-x', repoName: '' })
    const res = await media.fetchMedia(GITHUB_URL, settings)
    expect(res.ok).toBe(true)
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) {
      expect(new URL(c.url).host).toBe('api.github.com')
      expect(c.headers.authorization).toBe('Bearer ghp-x')
    }
  })

  it('リポジトリ欄が未入力でも、GitHub のトークンがあれば GitHub の保留を上げる', async () => {
    const github = {
      provider: 'github',
      repoPath: 'owner/repo-media',
      buildUrl: vi.fn((name: string) => buildRawMediaUrl('owner/repo-media', name)),
      ensureRepo: vi.fn(async () => ({ kind: 'ok' as const })),
      exists: vi.fn(async () => ({ kind: 'absent' as const })),
      upload: vi.fn(async () => ({ kind: 'ok' as const, mutation: null })),
      remove: vi.fn(),
      list: vi.fn(),
      fetchFile: vi.fn(),
      collapseHistory: vi.fn(async () => 'collapsed' as const),
    }
    const createMediaRemote = vi.fn(() => github)
    vi.doMock('../remote/media-remote', () => ({ createMediaRemote }))
    seedPending(FILE, GITHUB_URL)
    const media = await import('../media')
    const settings = makeSettings({ token: 'ghp-x', repoName: '' })
    expect(await media.retryPendingUploads(settings)).toEqual({ attempted: 1, uploaded: 1 })
    expect(createMediaRemote).toHaveBeenCalledWith(settings, 'github')
    expect(github.upload).toHaveBeenCalledTimes(1)
    expect(mediaStore.pending.size).toBe(0)
    expect(fetchFn).not.toHaveBeenCalled()
  })
})
