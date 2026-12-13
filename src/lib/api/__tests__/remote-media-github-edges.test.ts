/**
 * GitHub 版のメディアの操作の境目（#383 PR 11a）— 上の層から通して確かめる
 *
 * 手順を `api/remote/github-media.ts`・`github-media-history.ts` へ移したとき、モジュールの状態
 * （確認済みのリポ・既定ブランチ）とステータスの意味が移る前と同じかを、既存の特性化テストが
 * 押さえていない組み合わせで固定する:
 * - 作成の応答の既定ブランチ・422 の作成・本文が止まった確認の後の畳み込みの ref
 * - 並行変更の後の確かめの GET が 500・例外
 * - 422 以外の 4xx（421・423・408・410）は成功扱いにしない
 *
 * media.ts は毎回 vi.resetModules() + 動的 import で素から始める（既存のメディアのテストと同じ）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFetchMock, makeSettings, type FetchMock } from '../github/__tests__/fetch-mock'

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

const REPO_GET = /\/repos\/owner\/repo-media$/
const CONTENTS = '/repos/owner/repo-media/contents/'
const GIT_COMMITS = '/repos/owner/repo-media/git/commits'
const TREE_GET = '/repos/owner/repo-media/git/trees/HEAD'
const PUT_WITH_COMMIT = {
  status: 201,
  json: { content: {}, commit: { sha: 'c-put', tree: { sha: 't-put' } } },
}

function makeFile(name: string, content: string): File {
  return new File([new TextEncoder().encode(content) as BlobPart], name, { type: 'image/png' })
}

/** アップロードして背景の完了を待つ */
async function uploadAndWait(media: typeof import('../media')): Promise<boolean> {
  const res = await media.uploadMedia(makeFile('a.png', 'data'), makeSettings())
  if (!res.ok) throw new Error(`unexpected: ${JSON.stringify(res)}`)
  return await res.uploadDone
}

/** 既存のリポに対する、存在確認 404 → PUT（コミットあり）→ 畳み込み（既定ブランチ branch）の応答 */
function stageUploadAndCollapse(mock: FetchMock, branch: string) {
  mock
    .on('GET', CONTENTS, { status: 404, json: {} })
    .on('PUT', CONTENTS, PUT_WITH_COMMIT)
    .on('POST', GIT_COMMITS, { status: 201, json: { sha: 'c-orphan' } })
    .on('GET', `/git/ref/heads/${branch}`, { json: { object: { sha: 'c-put' } } })
    .on('PATCH', `/git/refs/heads/${branch}`, { json: {} })
}

let mock: FetchMock

beforeEach(() => {
  vi.resetModules()
  mediaStore.pending.clear()
  mediaStore.cache.clear()
  for (const fn of Object.values(mediaStore.fns)) fn.mockClear()
  mock = createFetchMock()
  vi.stubGlobal('fetch', mock.fn)
  vi.stubGlobal('navigator', { onLine: true })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('リポの確保と畳み込みの既定ブランチ', () => {
  it('GET 404 → 作成 201 の既定ブランチ（trunk）を、続く畳み込みの ref の読みと付け替えに使う', async () => {
    mock
      .on('GET', REPO_GET, { status: 404, json: {} })
      .on('POST', '/user/repos', { status: 201, json: { default_branch: 'trunk' } })
    stageUploadAndCollapse(mock, 'trunk')
    const media = await import('../media')

    expect(await uploadAndWait(media)).toBe(true)
    expect(mock.firstCall('GET', '/git/ref/heads/trunk')).toBeDefined()
    expect(mock.firstCall('PATCH', '/git/refs/heads/trunk')!.body).toEqual({
      sha: 'c-orphan',
      force: true,
    })
    expect(mediaStore.pending.size).toBe(0)
    mock.assertDrained()
  })

  it('GET 404 → 作成 422（並行作成）は確認済みになり、2 回目は通信しない。畳み込みは main', async () => {
    mock
      .on('GET', REPO_GET, { status: 404, json: {} })
      .on('POST', '/user/repos', { status: 422, json: {} })
    const media = await import('../media')

    expect(await media.ensureMediaRepo(makeSettings())).toEqual({ ok: true })
    const callsAfterFirst = mock.calls.length
    expect(await media.ensureMediaRepo(makeSettings())).toEqual({ ok: true })
    expect(mock.calls.length).toBe(callsAfterFirst)

    stageUploadAndCollapse(mock, 'main')
    expect(await uploadAndWait(media)).toBe(true)
    // 2 回目以降のアップロードでもリポの GET・POST は送らない
    expect(mock.callsMatching('GET', REPO_GET)).toHaveLength(1)
    expect(mock.callsMatching('POST', '/user/repos')).toHaveLength(1)
    expect(mock.firstCall('GET', '/git/ref/heads/main')).toBeDefined()
    mock.assertDrained()
  })

  it('GET 200 の本文が止まっても MEDIA_API_TIMEOUT_MS 後に確保は成功し、2 回目は通信しない。畳み込みは main', async () => {
    vi.useFakeTimers()
    const outer = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input)
      if (REPO_GET.test(url)) {
        // ヘッダは返るが本文が来ない
        return new Response(new ReadableStream({ start() {} }), { status: 200 })
      }
      return mock.fn(input, init)
    })
    vi.stubGlobal('fetch', outer)
    const media = await import('../media')

    let settled: unknown = 'pending'
    void media.ensureMediaRepo(makeSettings()).then((r) => (settled = r))
    await vi.advanceTimersByTimeAsync(media.MEDIA_API_TIMEOUT_MS - 1)
    expect(settled).toBe('pending')
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toEqual({ ok: true })

    expect(await media.ensureMediaRepo(makeSettings())).toEqual({ ok: true })
    expect(outer).toHaveBeenCalledTimes(1)

    vi.useRealTimers()
    stageUploadAndCollapse(mock, 'main')
    expect(await uploadAndWait(media)).toBe(true)
    expect(outer.mock.calls.filter(([u]) => REPO_GET.test(String(u)))).toHaveLength(1)
    expect(mock.firstCall('GET', '/git/ref/heads/main')).toBeDefined()
    mock.assertDrained()
  })
})

describe('並行変更（skipped_head_moved）の後の確かめ', () => {
  function stageHeadMoved() {
    mock
      .on('GET', REPO_GET, { json: { id: 1, default_branch: 'main' } })
      .on('GET', CONTENTS, { status: 404, json: {} })
      .on('PUT', CONTENTS, PUT_WITH_COMMIT)
      .on('POST', GIT_COMMITS, { status: 201, json: { sha: 'c-orphan' } })
      .on('GET', '/git/ref/heads/main', { json: { object: { sha: 'c-someone-else' } } })
  }

  it('確かめの GET が 500 なら「消えた」とはみなさず成功（dequeue する）', async () => {
    stageHeadMoved()
    mock.on('GET', CONTENTS, { status: 500, json: {} })
    const media = await import('../media')

    expect(await uploadAndWait(media)).toBe(true)
    expect(mediaStore.pending.size).toBe(0)
    expect(mock.callsMatching('PATCH', '/git/refs/heads/')).toHaveLength(0)
    mock.assertDrained()
  })

  it('確かめの GET が例外なら false（warn）で pending に残す', async () => {
    stageHeadMoved()
    let contentsGets = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : String(input)
        const method = (init?.method ?? 'GET').toUpperCase()
        if (method === 'GET' && url.includes(CONTENTS) && ++contentsGets === 2) {
          throw new TypeError('Failed to fetch')
        }
        return mock.fn(input, init)
      })
    )
    const media = await import('../media')

    expect(await uploadAndWait(media)).toBe(false)
    expect(mediaStore.pending.size).toBe(1)
    expect(console.warn).toHaveBeenCalled()
    mock.assertDrained()
  })
})

describe('422 以外の 4xx は成功扱いにしない', () => {
  it.each([421, 423])(
    'PUT %i はアップロードの失敗（pending に残る。422 だけが並行作成の成功）',
    async (status) => {
      mock
        .on('GET', REPO_GET, { json: { id: 1 } })
        .on('GET', CONTENTS, { status: 404, json: {} })
        .on('PUT', CONTENTS, { status, json: {} })
      const media = await import('../media')

      expect(await uploadAndWait(media)).toBe(false)
      expect(mediaStore.pending.size).toBe(1)
      expect(mock.callsMatching('POST', GIT_COMMITS)).toHaveLength(0)
      mock.assertDrained()
    }
  )

  it.each([421, 423])('リポの作成 %i は repo_unavailable（httpStatus つき）', async (status) => {
    mock
      .on('GET', REPO_GET, { status: 404, json: {} })
      .on('POST', '/user/repos', { status, json: {} })
    const media = await import('../media')

    expect(await media.ensureMediaRepo(makeSettings())).toEqual({
      ok: false,
      errorKind: 'repo_unavailable',
      httpStatus: status,
    })
    mock.assertDrained()
  })

  it.each([408, 410])('一覧の tree %i は fetch_failed（空に見せない）', async (status) => {
    mock.on('GET', TREE_GET, { status, json: {} })
    const library = await import('../media-library')

    expect(await library.listMediaAssets(makeSettings())).toEqual({
      ok: false,
      errorKind: 'fetch_failed',
      httpStatus: status,
    })
    mock.assertDrained()
  })
})
