// @vitest-environment jsdom
/**
 * MediaLibraryView の配線（#358 N4）: 削除時のライトボックス捕捉順序・
 * onDestroy クローズ・拡大ボタンの aria-label
 *
 * API 層（listMediaAssets / deleteMediaAsset / resolveMedia）だけを
 * フェイクに差し替え、controller・lightbox 状態・Modal 確認は実物で通す。
 * 確認ダイアログ本体（Modal.svelte）はマウントしないため、confirmAsync が
 * 設定した modalState の callback を直接呼んで「OK」を模す。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'))
const { mount, unmount, tick } = await import('svelte')

vi.mock('../../lib/i18n', () => ({
  _: {
    subscribe(run: (t: (key: string) => string) => void) {
      run((key) => key)
      return () => {}
    },
  },
}))

const listMediaAssetsMock = vi.hoisted(() => vi.fn())
const deleteMediaAssetMock = vi.hoisted(() => vi.fn())
const resolveMediaMock = vi.hoisted(() => vi.fn())

vi.mock('../../lib/api/media-library', () => ({
  listMediaAssets: listMediaAssetsMock,
  deleteMediaAsset: deleteMediaAssetMock,
}))
vi.mock('../../lib/api/media', () => ({
  resolveMedia: resolveMediaMock,
}))

const { default: MediaLibraryView } = await import('./MediaLibraryView.svelte')
const { openLightbox, closeLightbox, lightboxState } = await import('../../lib/ui/lightbox.svelte')
const { modalState, closeModal } = await import('../../lib/ui/ui.svelte')

const createObjectURLMock = vi.fn<(obj: Blob | MediaSource) => string>()
const revokeObjectURLMock = vi.fn<(url: string) => void>()
vi.stubGlobal(
  'URL',
  class extends URL {
    static createObjectURL = createObjectURLMock
    static revokeObjectURL = revokeObjectURLMock
  }
)

// jsdom に無い IntersectionObserver の最小スタブ。可視化を即時通知する
class FakeIntersectionObserver {
  private cb: IntersectionObserverCallback
  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb
  }
  observe(el: Element) {
    this.cb(
      [{ isIntersecting: true, target: el } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver
    )
  }
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] {
    return []
  }
}
vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)

const MEDIA_BASE = 'https://raw.githubusercontent.com/owner/repo-media/main'
const ASSET_NAME = '20260101-abcd1234-photo.png'
const ASSET = {
  name: ASSET_NAME,
  path: ASSET_NAME,
  size: 1000,
  sha: 'sha-1',
  rawUrl: `${MEDIA_BASE}/${ASSET_NAME}`,
}

let target: HTMLElement
let comp: ReturnType<typeof mount> | undefined
let blobCounter = 0

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function render() {
  comp = mount(MediaLibraryView, {
    target,
    props: { settings: { token: 't', repoName: 'owner/repo' } as never, onClose: () => {} },
  })
}

beforeEach(() => {
  closeLightbox()
  closeModal()
  listMediaAssetsMock.mockReset()
  deleteMediaAssetMock.mockReset()
  resolveMediaMock.mockReset()
  createObjectURLMock.mockReset()
  revokeObjectURLMock.mockReset()
  blobCounter = 0
  createObjectURLMock.mockImplementation(() => `blob:agasteer/thumb-${++blobCounter}`)
  listMediaAssetsMock.mockResolvedValue({ ok: true, assets: [ASSET], truncated: false })
  resolveMediaMock.mockResolvedValue({ ok: true, data: new ArrayBuffer(8) })
  deleteMediaAssetMock.mockResolvedValue({ ok: true })
  target = document.createElement('div')
  document.body.appendChild(target)
})

afterEach(async () => {
  try {
    if (comp) unmount(comp)
  } catch {}
  comp = undefined
  try {
    closeLightbox()
    closeModal()
    await tick()
  } catch {}
  target.remove()
  vi.restoreAllMocks()
})

describe('メディアライブラリの配線 (#358 N4)', () => {
  it('拡大ボタンの aria-label に asset.name が含まれる (N3)', async () => {
    render()
    await tick()
    await flush()
    await tick()
    const zoom = target.querySelector<HTMLElement>('.media-thumb-zoomable')
    expect(zoom).not.toBeNull()
    expect(zoom!.getAttribute('aria-label')).toContain(ASSET_NAME)
    expect(zoom!.getAttribute('aria-label')).toContain('media.lightbox.open')
  })

  it('削除成功時は捕捉済み thumbUrl と同一 src 表示中のライトボックスが閉じる（捕捉順序）', async () => {
    render()
    await tick()
    await flush()
    await tick()
    const thumbUrl = 'blob:agasteer/thumb-1'
    openLightbox(thumbUrl, ASSET_NAME)
    await tick()
    expect(lightboxState.value.show).toBe(true)
    target.querySelector<HTMLButtonElement>('.media-delete')!.click()
    await flush()
    // 確認ダイアログ（実 confirmAsync）が立つので OK を模す
    expect(modalState.value.show).toBe(true)
    modalState.value.callback?.()
    closeModal()
    await flush()
    await tick()
    expect(deleteMediaAssetMock).toHaveBeenCalled()
    // 削除で thumbUrls から消えた後に捕捉すると undefined になり閉じない。
    // 削除前に捕捉しているため、同一 src 表示中は畳める
    expect(lightboxState.value.show).toBe(false)
  })

  it('onDestroy で自サムネイル由来の表示中ライトボックスが閉じる', async () => {
    render()
    await tick()
    await flush()
    await tick()
    openLightbox('blob:agasteer/thumb-1', ASSET_NAME)
    await tick()
    expect(lightboxState.value.show).toBe(true)
    if (comp) unmount(comp)
    comp = undefined
    await tick()
    expect(lightboxState.value.show).toBe(false)
  })

  it('onDestroy で他所由来のライトボックスは巻き添えで閉じない', async () => {
    render()
    await tick()
    await flush()
    await tick()
    openLightbox('blob:agasteer/other', 'other.png')
    await tick()
    if (comp) unmount(comp)
    comp = undefined
    await tick()
    expect(lightboxState.value.show).toBe(true)
  })
})

describe('大きさの分からないアセット（GitLab の一覧。#383 PR 11b）', () => {
  it('size が null のアセットは大きさのセルが空（0 B と出さない）', async () => {
    listMediaAssetsMock.mockResolvedValue({
      ok: true,
      assets: [{ ...ASSET, size: null }],
      truncated: false,
    })
    render()
    await tick()
    await flush()
    await tick()
    const cell = target.querySelector('.media-size')
    expect(cell).not.toBeNull()
    expect(cell!.textContent!.trim()).toBe('')
  })

  it('比べのため: size が 1000 なら数字が出る', async () => {
    render()
    await tick()
    await flush()
    await tick()
    expect(target.querySelector('.media-size')!.textContent!.trim()).toBe('1000 B')
  })
})
