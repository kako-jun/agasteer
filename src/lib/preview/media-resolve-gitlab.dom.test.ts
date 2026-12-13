// @vitest-environment jsdom
/**
 * プレビューの GitLab のメディア URL（#383 PR 11b。設計書 §4.12）
 *
 * `resolveMedia`（本物）を通し、GitLab の URL の `<img>` が、gitlabToken があれば GitLab から取った本文の
 * Blob URL に差し替わり、無ければ通信せずにリトライのプレースホルダになることを確かめる。
 * IndexedDB（media-storage）は空のモック、fetch は GitLab の 2 本（プロジェクト・files/raw）だけを返す。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '../types'

vi.mock('../data/media-storage', () => ({
  putPendingMedia: vi.fn(async () => {}),
  getPendingMedia: vi.fn(async () => null),
  getAllPendingMedia: vi.fn(async () => []),
  deletePendingMedia: vi.fn(async () => {}),
  getCachedMedia: vi.fn(async () => null),
  putCachedMedia: vi.fn(async () => {}),
  deleteCachedMedia: vi.fn(async () => {}),
  getAllCachedMediaMeta: vi.fn(async () => []),
}))

const spy = vi.hoisted(() => ({ resolveMedia: vi.fn() }))
vi.mock('../api/media', async (importOriginal) => {
  const original = await importOriginal<typeof import('../api/media')>()
  spy.resolveMedia.mockImplementation(original.resolveMedia)
  return { ...original, resolveMedia: spy.resolveMedia }
})

const { createPreviewMediaResolver } = await import('./media-resolve')

const createObjectURLMock = vi.fn<(obj: Blob | MediaSource) => string>()
vi.stubGlobal(
  'URL',
  class extends URL {
    static createObjectURL = createObjectURLMock
    static revokeObjectURL = vi.fn()
  }
)

const FILE = '20261201-abcdef12-photo.png'
const GITLAB_URL = `https://gitlab.com/g/p-media/-/raw/main/${FILE}`
const translate = (key: string) => `t:${key}`

let fetchFn: ReturnType<typeof vi.fn>

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

async function flushAll(): Promise<void> {
  for (let i = 0; i < 5; i++) await flush()
}

function renderContainer(html: string): HTMLElement {
  const container = document.createElement('div')
  container.innerHTML = html
  document.body.appendChild(container)
  return container
}

beforeEach(() => {
  spy.resolveMedia.mockClear()
  createObjectURLMock.mockReset()
  createObjectURLMock.mockImplementation(() => 'blob:agasteer/gitlab-1')
  fetchFn = vi.fn(async (url: string) => {
    if (url === 'https://gitlab.com/api/v4/projects/g%2Fp-media') {
      return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 })
    }
    if (url.endsWith(`/repository/files/${FILE}/raw?ref=main`)) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
    }
    throw new Error(`unexpected ${url}`)
  })
  vi.stubGlobal('fetch', fetchFn)
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('プレビューの GitLab の URL', () => {
  it('gitlabToken があれば、resolveMedia がこの URL で呼ばれ、img は Blob URL に差し替わる', async () => {
    const settings = { token: 'ghp-x', gitlabToken: 'glpat-y', repoName: 'o/r' } as Settings
    const container = renderContainer(`<img src="${GITLAB_URL}" alt="photo">`)
    createPreviewMediaResolver().apply(container, settings, translate)
    await flushAll()
    expect(spy.resolveMedia).toHaveBeenCalledWith(GITLAB_URL, settings)
    const img = container.querySelector('img')
    expect(img?.getAttribute('src')).toBe('blob:agasteer/gitlab-1')
    expect(img?.getAttribute('alt')).toBe('photo')
    expect(
      fetchFn.mock.calls.every(([url]) => String(url).startsWith('https://gitlab.com/api/v4/'))
    ).toBe(true)
  })

  it('gitlabToken が無ければ通信せず、リトライのプレースホルダになる', async () => {
    const settings = { token: 'ghp-x', repoName: 'o/r' } as Settings
    const container = renderContainer(`<img src="${GITLAB_URL}" alt="photo">`)
    createPreviewMediaResolver().apply(container, settings, translate)
    await flushAll()
    expect(spy.resolveMedia).toHaveBeenCalledWith(GITLAB_URL, settings)
    expect(fetchFn).not.toHaveBeenCalled()
    expect(container.querySelector('img')).toBeNull()
    const placeholder = container.querySelector('.media-placeholder')
    expect(placeholder?.textContent).toContain('t:media.preview.unavailable')
    expect(placeholder?.querySelector('.media-placeholder-retry')).not.toBeNull()
  })
})
