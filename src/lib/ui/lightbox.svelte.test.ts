/**
 * 画像ライトボックスの状態管理（#358）の node テスト
 *
 * `ui.svelte.test.ts` 流儀: runes モジュール（`lightbox.svelte.ts`）を
 * 直接 import し、タイマー不要の純粋な状態遷移だけを検証する。
 * DOM 振る舞い（overlay/Esc/overflow ロック等）は
 * `ImageLightbox.dom.test.ts` が担う。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { closeLightbox, lightboxState, openLightbox } from './lightbox.svelte'
import ja from '../i18n/locales/ja.json'
import en from '../i18n/locales/en.json'

beforeEach(() => {
  closeLightbox()
})

describe('ライトボックスの初期状態 (#358)', () => {
  it('初期状態は show=false/src・alt ともに空文字', () => {
    expect(lightboxState.value.show).toBe(false)
    expect(lightboxState.value.src).toBe('')
    expect(lightboxState.value.alt).toBe('')
  })
})

describe('ライトボックスを開く (#358)', () => {
  it('openLightbox(src, alt) で show=true になり src/alt が反映される', () => {
    openLightbox('blob:agasteer/1', 'photo.png')
    expect(lightboxState.value.show).toBe(true)
    expect(lightboxState.value.src).toBe('blob:agasteer/1')
    expect(lightboxState.value.alt).toBe('photo.png')
  })

  it('openLightbox(src) は alt を省略でき、既定で空文字になる', () => {
    openLightbox('blob:agasteer/1')
    expect(lightboxState.value.show).toBe(true)
    expect(lightboxState.value.src).toBe('blob:agasteer/1')
    expect(lightboxState.value.alt).toBe('')
  })

  it('二重 open は後勝ちで上書きされる（単一スロット・2回目→3回目が最終表示）', () => {
    openLightbox('blob:agasteer/1', 'first.png')
    openLightbox('blob:agasteer/2', 'second.png')
    openLightbox('blob:agasteer/3', 'third.png')
    expect(lightboxState.value.show).toBe(true)
    expect(lightboxState.value.src).toBe('blob:agasteer/3')
    expect(lightboxState.value.alt).toBe('third.png')
  })
})

describe('ライトボックスを閉じる (#358)', () => {
  it('close は冪等（open→close→close で閉状態のまま・例外なし）', () => {
    openLightbox('blob:agasteer/1', 'photo.png')
    closeLightbox()
    expect(() => closeLightbox()).not.toThrow()
    expect(lightboxState.value.show).toBe(false)
    expect(lightboxState.value.src).toBe('')
    expect(lightboxState.value.alt).toBe('')
  })

  it('未 open 状態の close は何もしない（閉状態を維持）', () => {
    expect(lightboxState.value.show).toBe(false)
    expect(() => closeLightbox()).not.toThrow()
    expect(lightboxState.value.show).toBe(false)
    expect(lightboxState.value.src).toBe('')
    expect(lightboxState.value.alt).toBe('')
  })

  it('open→close→open で再表示できる（状態リセット）', () => {
    openLightbox('blob:agasteer/1', 'first.png')
    closeLightbox()
    openLightbox('blob:agasteer/2', 'second.png')
    expect(lightboxState.value.show).toBe(true)
    expect(lightboxState.value.src).toBe('blob:agasteer/2')
    expect(lightboxState.value.alt).toBe('second.png')
  })
})

describe('ライトボックスの i18n キー (#358)', () => {
  it('media.lightbox.open/loadFailed が ja/en 両方に存在し空でない', () => {
    for (const [name, dict] of [
      ['ja', ja],
      ['en', en],
    ] as const) {
      const lightbox = (dict as any).media?.lightbox
      expect(lightbox, `${name} media.lightbox`).toBeDefined()
      expect(typeof lightbox.open, `${name} media.lightbox.open`).toBe('string')
      expect(lightbox.open.length, `${name} media.lightbox.open`).toBeGreaterThan(0)
      expect(typeof lightbox.loadFailed, `${name} media.lightbox.loadFailed`).toBe('string')
      expect(lightbox.loadFailed.length, `${name} media.lightbox.loadFailed`).toBeGreaterThan(0)
    }
  })
})
