/**
 * メディアの上の層と「未対応」の同期先・トークンの無い同期先（#383 PR 11a・11b）
 *
 * 上の層（`api/media.ts`・`api/media-library.ts`）は、窓口 `createMediaRemote` が返すメディアの操作の
 * 結果だけで動く。操作が `unsupported` を返す同期先（11a の GitLab。11b のあとは GitLab の畳み込みだけ）と、
 * URL の同期先のトークンが無い場合（11b。E-2）は、上の層からは not_configured に見え、通信もコンソールの
 * 記録もしないことを固定する。
 * 窓口は、各操作の結果を設定できる偽の `MediaRemote` に差し替える（`buildUrl` は GitHub の raw URL）。
 *
 * `media/upload.ts`（uploadChain・retryInFlight）と `remote/` のメディアの操作（確認済みリポ・既定ブランチ）は
 * モジュールの状態を持つので、
 * 既存のメディアのテストと同じく vi.resetModules() + 動的 import で毎回素から始める。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeSettings } from '../github/__tests__/fetch-mock'
import { buildRawMediaUrl } from '../media/naming'
import type { MediaRemote } from '../remote/media-types'

// ============================================
// media-storage の in-memory モック（media.characterization.test.ts と同型）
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

const MEDIA_REPO = 'owner/repo-media'
const FILE_NAME = '20260709-abcd1234-x.png'
const RAW_URL = buildRawMediaUrl(MEDIA_REPO, FILE_NAME)

type FakeRemote = {
  [K in keyof MediaRemote]: MediaRemote[K] extends (...args: infer A) => infer R
    ? ReturnType<typeof vi.fn<(...args: A) => R>>
    : MediaRemote[K]
}

/** 各操作の結果を設定できる偽のメディアの操作。既定は「全部うまくいく」 */
function makeFakeRemote(overrides: Partial<FakeRemote> = {}): FakeRemote {
  return {
    provider: 'github',
    repoPath: MEDIA_REPO,
    buildUrl: vi.fn((fileName: string) => buildRawMediaUrl(MEDIA_REPO, fileName)),
    ensureRepo: vi.fn(async () => ({ kind: 'ok' as const })),
    exists: vi.fn(async () => ({ kind: 'absent' as const })),
    upload: vi.fn(async () => ({ kind: 'ok' as const, mutation: null })),
    remove: vi.fn(async () => ({ kind: 'ok' as const, mutation: null })),
    list: vi.fn(async () => ({ kind: 'empty' as const })),
    fetchFile: vi.fn(async () => ({ kind: 'ok' as const, data: new ArrayBuffer(1) })),
    collapseHistory: vi.fn(async () => 'collapsed' as const),
    ...overrides,
  } as FakeRemote
}

const UNSUPPORTED = { kind: 'unsupported' as const }

/** 窓口を偽物に差し替えてから上の層を読み込む */
async function loadWithRemote(remote: FakeRemote) {
  const createMediaRemote = vi.fn(() => remote as unknown as MediaRemote)
  vi.doMock('../remote/media-remote', () => ({ createMediaRemote }))
  const media = await import('../media')
  const library = await import('../media-library')
  return { media, library, createMediaRemote }
}

function makeFile(name: string, content: string): File {
  return new File([new TextEncoder().encode(content) as BlobPart], name, { type: 'image/png' })
}

function seedPending(filename: string, url: string, enqueuedAt = 1) {
  const item = {
    filename,
    url,
    data: new Uint8Array(3).buffer as ArrayBuffer,
    size: 3,
    mimeType: 'image/png',
    enqueuedAt,
  }
  mediaStore.pending.set(filename, item)
  return item
}

/** fire-and-forget（resolveMedia のキャッシュ書き込み）を流しきる */
async function flushAsync(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
}

let fetchFn: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.resetModules()
  mediaStore.pending.clear()
  mediaStore.cache.clear()
  for (const fn of Object.values(mediaStore.fns)) fn.mockClear()
  fetchFn = vi.fn(async () => {
    throw new Error('fetch must not be called')
  })
  vi.stubGlobal('fetch', fetchFn)
  vi.stubGlobal('navigator', { onLine: true })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.doUnmock('../remote/media-remote')
  vi.doUnmock('../media/media-url')
  vi.doUnmock('../../sync/sync-target')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** unsupported 系で毎回確かめる: コンソールに記録しない */
function expectSilent() {
  expect(console.error).not.toHaveBeenCalled()
  expect(console.warn).not.toHaveBeenCalled()
}

// ============================================
// ensureMediaRepo（本物の窓口）
// ============================================

describe('ensureMediaRepo（本物の窓口）', () => {
  it('GitHub の設定で gitlabToken が無ければ、URL から読んだ同期先が gitlab のとき not_configured（通信しない）', async () => {
    const media = await import('../media')
    const res = await media.ensureMediaRepo(makeSettings(), {
      provider: 'gitlab',
      repoPath: 'g/p-media',
    })
    expect(res).toEqual({ ok: false, errorKind: 'not_configured' })
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })
})

describe('ensureMediaRepo と、HTTP では表せない確保の失敗（unexpected。#383 PR 11b）', () => {
  it('確保が unexpected なら repo_unavailable で、httpStatus を持たない（200 などを付けない）', async () => {
    const remote = makeFakeRemote({
      ensureRepo: vi.fn(async () => ({ kind: 'unexpected' as const })),
    })
    const { media } = await loadWithRemote(remote)
    const res = await media.ensureMediaRepo(makeSettings())
    expect(res).toEqual({ ok: false, errorKind: 'repo_unavailable' })
    expect('httpStatus' in res).toBe(false)
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })
})

// ============================================
// uploadMedia（背景アップロード）
// ============================================

describe('uploadMedia と未対応の操作', () => {
  async function upload(remote: FakeRemote) {
    const { media } = await loadWithRemote(remote)
    const res = await media.uploadMedia(makeFile('x.png', 'data'), makeSettings())
    if (!res.ok) throw new Error(`unexpected: ${JSON.stringify(res)}`)
    return { url: res.url, done: await res.uploadDone }
  }

  it('exists が unsupported なら uploadDone は false、pending に残り、キャッシュに載らない', async () => {
    const remote = makeFakeRemote({ exists: vi.fn(async () => UNSUPPORTED) })
    const { done } = await upload(remote)
    expect(done).toBe(false)
    expect(mediaStore.pending.size).toBe(1)
    expect(mediaStore.cache.size).toBe(0)
    expect(remote.upload).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })

  it('exists が absent・upload が unsupported なら uploadDone は false、pending に残る', async () => {
    const remote = makeFakeRemote({ upload: vi.fn(async () => UNSUPPORTED) })
    const { done } = await upload(remote)
    expect(done).toBe(false)
    expect(mediaStore.pending.size).toBe(1)
    expect(mediaStore.cache.size).toBe(0)
    expect(remote.collapseHistory).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })

  it('ensureRepo が unsupported なら uploadDone は false で、exists を呼ばない', async () => {
    const remote = makeFakeRemote({ ensureRepo: vi.fn(async () => UNSUPPORTED) })
    const { done } = await upload(remote)
    expect(done).toBe(false)
    expect(remote.exists).not.toHaveBeenCalled()
    expect(mediaStore.pending.size).toBe(1)
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })

  it('畳み込みが unsupported でも、アップロードが済んでいれば成功（dequeue・キャッシュ・再確認なし。E-1）', async () => {
    const remote = makeFakeRemote({
      upload: vi.fn(async () => ({
        kind: 'ok' as const,
        mutation: { commitSha: 'c1', treeSha: null },
      })),
      collapseHistory: vi.fn(async () => 'unsupported' as const),
    })
    const { url, done } = await upload(remote)
    expect(done).toBe(true)
    expect(remote.collapseHistory).toHaveBeenCalledWith(MEDIA_REPO, {
      commitSha: 'c1',
      treeSha: null,
    })
    expect(mediaStore.pending.size).toBe(0)
    expect(mediaStore.cache.has(url)).toBe(true)
    // skipped_head_moved でないので、自ファイルの存在の確かめ直しはしない（dedup の 1 回だけ）
    expect(remote.exists).toHaveBeenCalledTimes(1)
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })

  it('URL を作れない同期先（buildUrl が例外）は file_unreadable でなく not_configured。pending に入れない', async () => {
    const remote = makeFakeRemote({
      buildUrl: vi.fn(() => {
        throw new Error('not supported yet')
      }),
      ensureRepo: vi.fn(async () => UNSUPPORTED),
    })
    const { media } = await loadWithRemote(remote)
    const res = await media.uploadMedia(makeFile('x.png', 'data'), makeSettings())
    expect(res).toEqual({ ok: false, errorKind: 'not_configured' })
    expect(mediaStore.fns.putPendingMedia).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
    // 組み立ての例外は黙って捨てず warn を 1 回残す（file_unreadable の error ではない）
    expect(console.error).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledTimes(1)
  })

  it('窓口の作成（createMediaRemote）の例外は not_configured に化けさせず、今までどおり file_unreadable', async () => {
    vi.doMock('../remote/media-remote', () => ({
      createMediaRemote: () => {
        throw new Error('broken settings')
      },
    }))
    const media = await import('../media')
    const res = await media.uploadMedia(makeFile('x.png', 'data'), makeSettings())
    expect(res).toEqual({ ok: false, errorKind: 'file_unreadable' })
    expect(mediaStore.fns.putPendingMedia).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledTimes(1)
  })

  it('GitLab 版が窓口から返ると URL は GitLab の形式。gitlabToken が無ければ背景のアップロードは通信せず pending に残る', async () => {
    const { GitLabMedia } = await import('../remote/gitlab-media')
    const gitlab = new GitLabMedia('g/p', '')
    vi.doMock('../remote/media-remote', () => ({ createMediaRemote: () => gitlab }))
    const media = await import('../media')
    const res = await media.uploadMedia(makeFile('x.png', 'data'), makeSettings())
    if (!res.ok) throw new Error('expected ok')
    expect(res.url).toMatch(
      /^https:\/\/gitlab\.com\/g\/p-media\/-\/raw\/main\/\d{8}-[0-9a-f]{8}-x\.png$/
    )
    expect(await res.uploadDone).toBe(false)
    expect(mediaStore.pending.size).toBe(1)
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })
})

// ============================================
// listMediaAssets・deleteMediaAsset
// ============================================

describe('メディアライブラリと未対応の操作', () => {
  it('listMediaAssets: list が unexpected（HTTP は成功・応答が想定外）なら fetch_failed でステータスなし（#384）', async () => {
    const remote = makeFakeRemote({ list: vi.fn(async () => ({ kind: 'unexpected' as const })) })
    const { library } = await loadWithRemote(remote)
    expect(await library.listMediaAssets(makeSettings())).toEqual({
      ok: false,
      errorKind: 'fetch_failed',
    })
    expect(remote.buildUrl).not.toHaveBeenCalled()
    expectSilent()
  })

  it('listMediaAssets: list が unsupported なら not_configured', async () => {
    const remote = makeFakeRemote({ list: vi.fn(async () => UNSUPPORTED) })
    const { library } = await loadWithRemote(remote)
    expect(await library.listMediaAssets(makeSettings())).toEqual({
      ok: false,
      errorKind: 'not_configured',
    })
    expect(remote.list).toHaveBeenCalledWith(MEDIA_REPO)
    expect(remote.buildUrl).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })

  it('deleteMediaAsset: remove が unsupported なら not_configured で、ローカルの evict もしない', async () => {
    const remote = makeFakeRemote({ remove: vi.fn(async () => UNSUPPORTED) })
    const { library } = await loadWithRemote(remote)
    expect(await library.deleteMediaAsset(makeSettings(), FILE_NAME, 'sha-1')).toEqual({
      ok: false,
      errorKind: 'not_configured',
    })
    expect(remote.remove).toHaveBeenCalledWith({ repoPath: MEDIA_REPO, path: FILE_NAME }, 'sha-1')
    expect(mediaStore.fns.deleteCachedMedia).not.toHaveBeenCalled()
    expect(mediaStore.fns.deletePendingMedia).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })

  it('deleteMediaAsset: 削除が済み、畳み込みが unsupported でも成功し、ローカルから evict する', async () => {
    const remote = makeFakeRemote({
      remove: vi.fn(async () => ({
        kind: 'ok' as const,
        mutation: { commitSha: 'c-del', treeSha: null },
      })),
      collapseHistory: vi.fn(async () => 'unsupported' as const),
    })
    mediaStore.cache.set(RAW_URL, { url: RAW_URL, data: new ArrayBuffer(1), size: 1 })
    seedPending(FILE_NAME, RAW_URL)
    const { library } = await loadWithRemote(remote)
    expect(await library.deleteMediaAsset(makeSettings(), FILE_NAME, 'sha-1')).toEqual({
      ok: true,
    })
    expect(remote.collapseHistory).toHaveBeenCalledWith(MEDIA_REPO, {
      commitSha: 'c-del',
      treeSha: null,
    })
    expect(mediaStore.fns.deleteCachedMedia).toHaveBeenCalledWith(RAW_URL)
    expect(mediaStore.fns.deletePendingMedia).toHaveBeenCalledWith(FILE_NAME)
    expect(mediaStore.cache.size).toBe(0)
    expect(mediaStore.pending.size).toBe(0)
    expectSilent()
  })

  it('listMediaAssets: アセットの rawUrl は窓口の buildUrl が作る（GitHub の形を直に組まない）', async () => {
    const remote = makeFakeRemote({
      buildUrl: vi.fn((fileName: string) => `x://${fileName}`),
      list: vi.fn(async () => ({
        kind: 'ok' as const,
        entries: [{ path: FILE_NAME, type: 'blob', sha: 's1', size: 3 }],
        truncated: false,
      })),
    })
    const { library } = await loadWithRemote(remote)
    const res = await library.listMediaAssets(makeSettings())
    expect(res).toEqual({
      ok: true,
      assets: [
        { name: FILE_NAME, path: FILE_NAME, size: 3, sha: 's1', rawUrl: `x://${FILE_NAME}` },
      ],
      truncated: false,
    })
  })
})

// ============================================
// fetchMedia・resolveMedia
// ============================================

describe('取得と未対応の操作', () => {
  it('fetchMedia: fetchFile が unsupported なら not_configured。resolveMedia 経由でもキャッシュに書かない', async () => {
    const remote = makeFakeRemote({ fetchFile: vi.fn(async () => UNSUPPORTED) })
    const { media } = await loadWithRemote(remote)
    expect(await media.fetchMedia(RAW_URL, makeSettings())).toEqual({
      ok: false,
      errorKind: 'not_configured',
    })
    expect(await media.resolveMedia(RAW_URL, makeSettings())).toEqual({
      ok: false,
      errorKind: 'not_configured',
    })
    await flushAsync()
    expect(mediaStore.fns.putCachedMedia).not.toHaveBeenCalled()
    expect(mediaStore.cache.size).toBe(0)
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })
})

// ============================================
// URL のホストで同期先を選ぶ（設定の同期先でなく）
// ============================================

describe('URL のホストで同期先を選ぶ（本物の窓口）', () => {
  /** GitHub の URL を gitlab と読む parseMediaUrl に差し替える（他の形式の部品はそのまま） */
  function mockParseAsGitLab() {
    vi.doMock('../media/media-url', async (importOriginal) => {
      const original = await importOriginal<typeof import('../media/media-url')>()
      return {
        ...original,
        parseMediaUrl: (url: string) => {
          const parsed = original.parseMediaUrl(url)
          return parsed ? { ...parsed, provider: 'gitlab' as const } : null
        },
      }
    })
  }

  it('GitHub の設定（gitlabToken なし）で fetchMedia しても、URL が gitlab なら not_configured（通信しない）', async () => {
    mockParseAsGitLab()
    const media = await import('../media')
    expect(await media.fetchMedia(RAW_URL, makeSettings())).toEqual({
      ok: false,
      errorKind: 'not_configured',
    })
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })

  it('URL が gitlab の pending は、gitlabToken が無ければ retryPendingUploads で失敗 1 件として残る（通信しない）', async () => {
    mockParseAsGitLab()
    seedPending(FILE_NAME, RAW_URL)
    const media = await import('../media')
    expect(await media.retryPendingUploads(makeSettings())).toEqual({ attempted: 1, uploaded: 0 })
    expect(mediaStore.pending.size).toBe(1)
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })
})

// ============================================
// 設定の同期先が GitLab でトークンが無い
// ============================================

describe('設定の同期先が GitLab で gitlabToken が無く、GitHub のトークンも無ければ、メディアは全部 not_configured（通信しない）', () => {
  it('アップロード・一覧・削除・取得・確保は not_configured、リトライは {0, 0}', async () => {
    vi.doMock('../../sync/sync-target', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../sync/sync-target')>()),
      getSyncTarget: () => ({ provider: 'gitlab', token: '', repoName: 'g/p' }),
    }))
    seedPending(FILE_NAME, RAW_URL)
    const media = await import('../media')
    const library = await import('../media-library')
    const settings = makeSettings({ token: '' })
    const notConfigured = { ok: false, errorKind: 'not_configured' }
    expect(await media.uploadMedia(makeFile('x.png', 'data'), settings)).toEqual(notConfigured)
    expect(await library.listMediaAssets(settings)).toEqual(notConfigured)
    expect(await library.deleteMediaAsset(settings, FILE_NAME, 'sha')).toEqual(notConfigured)
    expect(await media.fetchMedia(RAW_URL, settings)).toEqual(notConfigured)
    expect(await media.ensureMediaRepo(settings)).toEqual(notConfigured)
    expect(await media.retryPendingUploads(settings)).toEqual({ attempted: 0, uploaded: 0 })
    expect(mediaStore.pending.size).toBe(1)
    expect(fetchFn).not.toHaveBeenCalled()
    expectSilent()
  })
})

describe('URL から始まる操作は、設定の同期先でなく URL の同期先のトークンで決める（#384・E-2）', () => {
  it('設定の同期先が GitLab で gitlabToken が無くても、GitHub の URL は token で読み、保留も上げる', async () => {
    vi.doMock('../../sync/sync-target', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../sync/sync-target')>()),
      getSyncTarget: () => ({ provider: 'gitlab', token: '', repoName: 'g/p' }),
    }))
    const remote = makeFakeRemote()
    const { media, library, createMediaRemote } = await loadWithRemote(remote)
    seedPending(FILE_NAME, RAW_URL)
    const settings = makeSettings()
    const notConfigured = { ok: false, errorKind: 'not_configured' }
    // 置き場を設定から決める操作は、設定の同期先のトークンが無いので止まる
    expect(await media.uploadMedia(makeFile('x.png', 'data'), settings)).toEqual(notConfigured)
    expect(await library.listMediaAssets(settings)).toEqual(notConfigured)
    expect(await media.ensureMediaRepo(settings)).toEqual(notConfigured)
    // URL から始まる操作は GitHub のトークンで進む
    expect((await media.fetchMedia(RAW_URL, settings)).ok).toBe(true)
    expect(await media.retryPendingUploads(settings)).toEqual({ attempted: 1, uploaded: 1 })
    expect(createMediaRemote).toHaveBeenCalledWith(settings, 'github')
    expect(remote.fetchFile).toHaveBeenCalledTimes(1)
    expect(remote.upload).toHaveBeenCalledTimes(1)
    expect(mediaStore.pending.size).toBe(0)
  })
})

// ============================================
// 解析できない pending
// ============================================

describe('pending の URL を解析できない', () => {
  it('そのアイテムは false（warn 1 回）で残り、窓口も通信も使わない', async () => {
    const remote = makeFakeRemote()
    const { media, createMediaRemote } = await loadWithRemote(remote)
    seedPending('broken.png', 'https://example.com/broken.png')
    expect(await media.retryPendingUploads(makeSettings())).toEqual({ attempted: 1, uploaded: 0 })
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(createMediaRemote).not.toHaveBeenCalled()
    expect(mediaStore.pending.size).toBe(1)
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

// ============================================
// GitHub と GitLab の保留が混ざる（#384）
// ============================================

describe('GitHub と GitLab の保留が混ざる（URL の同期先のトークンがあるものだけ上げる。#384）', () => {
  const GITLAB_FILE = '20260709-ef567890-y.png'
  const GITLAB_RAW_URL = `https://gitlab.com/g/p-media/-/raw/main/${GITLAB_FILE}`

  /** 同期先ごとに別の偽の窓口を返す */
  async function loadWithRemotes() {
    const github = makeFakeRemote()
    const gitlab = makeFakeRemote({ provider: 'gitlab', repoPath: 'g/p-media' } as never)
    const createMediaRemote = vi.fn(
      (_s: unknown, provider?: string) =>
        (provider === 'gitlab' ? gitlab : github) as unknown as MediaRemote
    )
    vi.doMock('../remote/media-remote', () => ({ createMediaRemote }))
    const media = await import('../media')
    return { media, github, gitlab, createMediaRemote }
  }
  const usedProviders = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map((c) => c[1])

  it('GitHub のトークンだけ: GitHub の保留は上がり、GitLab の保留は残る（GitLab の窓口・通信は使わない）', async () => {
    const { media, github, gitlab, createMediaRemote } = await loadWithRemotes()
    seedPending(FILE_NAME, RAW_URL, 1)
    seedPending(GITLAB_FILE, GITLAB_RAW_URL, 2)
    const settings = makeSettings({ token: 'ghp-x', gitlabToken: '' })
    expect(await media.retryPendingUploads(settings)).toEqual({ attempted: 2, uploaded: 1 })
    expect(github.upload).toHaveBeenCalledTimes(1)
    expect(gitlab.upload).not.toHaveBeenCalled()
    expect(gitlab.ensureRepo).not.toHaveBeenCalled()
    expect(usedProviders(createMediaRemote)).not.toContain('gitlab')
    expect([...mediaStore.pending.keys()]).toEqual([GITLAB_FILE])
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('GitLab のトークンだけ: GitLab の保留は上がり、GitHub の保留は残る（GitHub の窓口・通信は使わない）', async () => {
    const { media, github, gitlab, createMediaRemote } = await loadWithRemotes()
    seedPending(FILE_NAME, RAW_URL, 1)
    seedPending(GITLAB_FILE, GITLAB_RAW_URL, 2)
    const settings = makeSettings({ token: '', gitlabToken: 'glpat-y' })
    expect(await media.retryPendingUploads(settings)).toEqual({ attempted: 2, uploaded: 1 })
    expect(gitlab.upload).toHaveBeenCalledTimes(1)
    expect(github.upload).not.toHaveBeenCalled()
    expect(github.ensureRepo).not.toHaveBeenCalled()
    expect(usedProviders(createMediaRemote)).not.toContain('github')
    expect([...mediaStore.pending.keys()]).toEqual([FILE_NAME])
    expect(fetchFn).not.toHaveBeenCalled()
  })
})
