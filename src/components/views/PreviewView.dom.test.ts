// @vitest-environment jsdom
/**
 * PreviewView の配線（#358 S3/S4・N4）: キーボードで画像を開く・
 * 表示中の再レンダリング revoke で畳む・onDestroy クローズ
 *
 * resolveMedia だけをフェイクに差し替え、marked/DOMPurify・resolver・
 * lightbox 状態は実物で通す。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('svelte', async () => await import('../../../node_modules/svelte/src/index-client.js'))
const { mount, unmount, tick } = await import('svelte')

vi.mock('svelte-i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('svelte-i18n')>()
  return {
    ...actual,
    _: {
      subscribe(run: (t: (key: string) => string) => void) {
        run((key) => key)
        return () => {}
      },
    },
  }
})

const resolveMediaMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/api/media', () => ({
  resolveMedia: resolveMediaMock,
}))

const { default: PreviewView } = await import('./PreviewView.svelte')
const { createReactiveLeaf } = await import('./PreviewView.test-helper.svelte')
const { openLightbox, closeLightbox, lightboxState } = await import('../../lib/ui/lightbox.svelte')

// 初回の動的 import のコストで先頭テストが遅くなるのを避けるための先読み。待ちは vi.waitFor が担う
await import('marked')
await import('dompurify')

const createObjectURLMock = vi.fn<(obj: Blob | MediaSource) => string>()
const revokeObjectURLMock = vi.fn<(url: string) => void>()
vi.stubGlobal(
  'URL',
  class extends URL {
    static createObjectURL = createObjectURLMock
    static revokeObjectURL = revokeObjectURLMock
  }
)

const MEDIA_BASE = 'https://raw.githubusercontent.com/owner/repo-media/main'
const PNG_URL = `${MEDIA_BASE}/20260101-abcd1234-photo.png`

let target: HTMLElement
let comp: ReturnType<typeof mount> | undefined
let blobCounter = 0

// テスト全体の timeout（既定 5 秒）より短くして、失敗を waitFor の失敗として見せる
const WAIT_TIMEOUT_MS = 4000

/**
 * レンダリングと Blob 解決の完了を「状態」で待つ（#388）。
 * 以前は setTimeout(0) を固定回数回すだけで、marked/DOMPurify の動的 import が
 * 負荷下でそれより遅れると、本文未描画のまま次のアサートに進んでいた。
 * 本文が描画され、解決中プレースホルダが無くなるまでを条件で待つ。
 */
async function settle() {
  await vi.waitFor(
    () => {
      expect(target.querySelector('.preview-content')).not.toBeNull()
      expect(target.querySelector('.media-placeholder')).toBeNull()
    },
    { timeout: WAIT_TIMEOUT_MS, interval: 5 }
  )
  await tick()
}

function makeLeaf(content: string) {
  return {
    id: 'leaf-1',
    title: 'leaf',
    noteId: 'note-1',
    content,
    updatedAt: 0,
    order: 0,
  } as never
}

function render(content: string) {
  const leaf = createReactiveLeaf(makeLeaf(content) as unknown as { content: string })
  comp = mount(PreviewView, { target, props: { leaf: leaf as never } })
  return leaf
}

const previewImg = () => target.querySelector<HTMLImageElement>('.preview-content img')

beforeEach(() => {
  closeLightbox()
  resolveMediaMock.mockReset()
  createObjectURLMock.mockReset()
  revokeObjectURLMock.mockReset()
  blobCounter = 0
  createObjectURLMock.mockImplementation(() => `blob:agasteer/preview-${++blobCounter}`)
  resolveMediaMock.mockResolvedValue({ ok: true, data: new ArrayBuffer(8) })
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
    await tick()
  } catch {}
  target.remove()
  vi.restoreAllMocks()
})

describe('プレビュー画像のキーボード操作 (#358 S4)', () => {
  it('解決済み画像は tabindex=0 で Enter によりライトボックスが開く', async () => {
    render(`![photo](${PNG_URL})`)
    await settle()
    const img = previewImg()
    expect(img).not.toBeNull()
    expect(img!.tabIndex).toBe(0)
    expect(img!.getAttribute('src')).toBe('blob:agasteer/preview-1')
    img!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()
    expect(lightboxState.value.show).toBe(true)
    expect(lightboxState.value.src).toBe('blob:agasteer/preview-1')
  })

  it('Space でも開く', async () => {
    render(`![photo](${PNG_URL})`)
    await settle()
    previewImg()!.dispatchEvent(new window.KeyboardEvent('keydown', { key: ' ', bubbles: true }))
    await tick()
    expect(lightboxState.value.show).toBe(true)
  })

  it('外部 URL 画像（リゾルバ非経由）も tabindex が付き Enter で開く', async () => {
    render('![ext](https://example.com/a.png)')
    await settle()
    const img = previewImg()
    expect(img).not.toBeNull()
    expect(img!.tabIndex).toBe(0)
    img!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()
    expect(lightboxState.value.show).toBe(true)
    expect(lightboxState.value.src).toContain('https://example.com/a.png')
  })
})

describe('プレビューの破棄・再レンダリング (#358 S3/N4)', () => {
  it('onDestroy で自 resolver 由来の表示中ライトボックスが閉じる', async () => {
    render(`![photo](${PNG_URL})`)
    await settle()
    openLightbox('blob:agasteer/preview-1', 'photo')
    await tick()
    expect(lightboxState.value.show).toBe(true)
    if (comp) unmount(comp)
    comp = undefined
    await tick()
    expect(lightboxState.value.show).toBe(false)
  })

  it('onDestroy で他所由来のライトボックスは巻き添えで閉じない', async () => {
    render(`![photo](${PNG_URL})`)
    await settle()
    openLightbox('blob:agasteer/other', 'other')
    await tick()
    if (comp) unmount(comp)
    comp = undefined
    await tick()
    expect(lightboxState.value.show).toBe(true)
  })

  it('表示中にコンテンツから画像が消えたら revoke 済み URL の残像を畳む', async () => {
    const leaf = render(`![photo](${PNG_URL})`)
    await settle()
    openLightbox('blob:agasteer/preview-1', 'photo')
    await tick()
    expect(lightboxState.value.show).toBe(true)
    // leaf の差し替え（リーフ切替相当）を模して再マウントせず内容だけ変える。
    // props の reactive 経由で伝わらない場合は再描画自体が起きないため、
    // そのときは unmount せず DOM が変わったこと自体を先に確認する
    leaf.content = '画像なし'
    await vi.waitFor(
      () => expect(target.querySelector('.preview-content')?.textContent).toContain('画像なし'),
      { timeout: WAIT_TIMEOUT_MS, interval: 5 }
    )
    await tick()
    // 再レンダリングが伝播した場合のみ畳みを要求する（伝播しない環境では
    // 下の onDestroy テストが破棄経路を担保する）
    expect(target.querySelector('.preview-content')?.textContent).toContain('画像なし')
    expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:agasteer/preview-1')
    expect(lightboxState.value.show).toBe(false)
  })
})

describe('プレビュー内 HTML の form (#448)', () => {
  it('form は取り除き、中の文章は残す', async () => {
    render(
      '<form action="https://example.com/post" method="post"><p>body text</p><button type="submit">send</button></form>'
    )
    await settle()
    const content = target.querySelector('.preview-content')!
    expect(content.querySelector('form')).toBeNull()
    expect(content.textContent).toContain('body text')
  })
})
