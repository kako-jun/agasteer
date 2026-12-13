/**
 * GitHub 版のメディアの操作 `GithubMedia` の単体の境目（#383 PR 11a）
 *
 * 上の層を通した通信は `api/__tests__/media*.test.ts` が固定する。ここでは、移した先のクラスそのものの
 * 契約（tree SHA の無い変更は畳まない・通信の例外は投げる・確認済みのリポは `SyncRemote.media` と
 * 窓口で共有する）を固定する。確認済みのリポはモジュールの状態なので、毎回読み込み直す。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFetchMock, makeSettings, type FetchMock } from '../github/__tests__/fetch-mock'

const REPO = 'owner/repo-media'
const FILE = { repoPath: REPO, path: '20260101-abcdef12-a.png' }

let mock: FetchMock

beforeEach(() => {
  vi.resetModules()
  mock = createFetchMock()
  vi.stubGlobal('fetch', mock.fn)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function loadGithubMedia() {
  const { createMediaRemote } = await import('./media-remote')
  return createMediaRemote(makeSettings())
}

describe('GithubMedia', () => {
  it('collapseHistory: tree SHA の無い変更は畳まずに failed（通信しない）', async () => {
    const media = await loadGithubMedia()
    expect(await media.collapseHistory(REPO, { commitSha: 'c', treeSha: null })).toBe('failed')
    expect(mock.fn).not.toHaveBeenCalled()
  })

  it('SyncRemote.media で確保したリポは、窓口 createMediaRemote から作った版でも確認済み（通信しない）', async () => {
    mock.on('GET', /\/repos\/owner\/repo-media$/, { json: { id: 1, default_branch: 'main' } })
    const { GithubRemote } = await import('./github-remote')
    const { createMediaRemote } = await import('./media-remote')
    const settings = makeSettings()

    expect(await new GithubRemote(settings).media.ensureRepo(REPO)).toEqual({ kind: 'ok' })
    expect(mock.fn).toHaveBeenCalledTimes(1)
    expect(await createMediaRemote(settings).ensureRepo(REPO)).toEqual({ kind: 'ok' })
    expect(mock.fn).toHaveBeenCalledTimes(1)
    mock.assertDrained()
  })

  it('exists: fetch の reject はそのまま reject（上の層の catch が受ける）', async () => {
    const error = new TypeError('Failed to fetch')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw error
      })
    )
    const media = await loadGithubMedia()
    await expect(media.exists(FILE)).rejects.toBe(error)
  })

  it('fetchFile: 本文の arrayBuffer() の reject はそのまま reject', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error('body broken'))
              },
            }),
            { status: 200 }
          )
      )
    )
    const media = await loadGithubMedia()
    await expect(media.fetchFile(FILE)).rejects.toThrow()
  })
})
