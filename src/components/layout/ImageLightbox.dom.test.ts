// @vitest-environment jsdom
/**
 * ImageLightbox（#358）: overlay 表示・閉じる経路・読み込み失敗・overflow ロック
 *
 * `GitHubSettings.dom.test.ts` 流儀の mount/unmount で検証する。
 * 状態そのもの（open/close の後勝ち・冪等）は `lightbox.svelte.test.ts` が担い、
 * ここでは実 DOM の振る舞いだけを見る。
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

const { default: ImageLightbox } = await import('./ImageLightbox.svelte')
const { openLightbox, closeLightbox, lightboxState } = await import('../../lib/ui/lightbox.svelte')
const { modalState, closeModal } = await import('../../lib/ui/ui.svelte')

let target: HTMLElement
let comp: ReturnType<typeof mount> | undefined

function render() {
  comp = mount(ImageLightbox, { target })
}

const overlay = () => target.querySelector<HTMLElement>('.lightbox-overlay')
const content = () => target.querySelector<HTMLElement>('.lightbox-content')
const img = () => target.querySelector<HTMLImageElement>('.lightbox-image')
const errorBox = () => target.querySelector<HTMLElement>('.lightbox-error')

function keydown(key: string) {
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }))
}

function tabKey(shiftKey = false) {
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, shiftKey }))
}

/** 初期フォーカスの setTimeout(0) を流しきる */
function flushTimers(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  closeLightbox()
  closeModal()
  document.body.style.overflow = ''
  target = document.createElement('div')
  document.body.appendChild(target)
  render()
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
  document.body.style.overflow = ''
  target.remove()
  vi.restoreAllMocks()
})

describe('オーバーレイの表示 (#358)', () => {
  it('show=false では overlay が DOM に存在しない', async () => {
    await tick()
    expect(lightboxState.value.show).toBe(false)
    expect(overlay()).toBeNull()
  })

  it('show=true では overlay と img（src/alt 反映）が表示される', async () => {
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    expect(overlay()).not.toBeNull()
    expect(img()).not.toBeNull()
    expect(img()!.getAttribute('src')).toBe('blob:agasteer/1')
    expect(img()!.getAttribute('alt')).toBe('photo.png')
  })
})

describe('閉じる経路 (#358)', () => {
  it('Esc キー（window keydown）で閉じる', async () => {
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    keydown('Escape')
    await tick()
    expect(lightboxState.value.show).toBe(false)
    expect(overlay()).toBeNull()
  })

  it('Esc 以外のキー（例 Enter）では閉じない', async () => {
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    keydown('Enter')
    await tick()
    expect(lightboxState.value.show).toBe(true)
    expect(overlay()).not.toBeNull()
  })

  it('非表示中の Esc は何もしない（誤作動なし）', async () => {
    await tick()
    expect(() => keydown('Escape')).not.toThrow()
    await tick()
    expect(lightboxState.value.show).toBe(false)
    expect(overlay()).toBeNull()
  })

  it('背景 overlay クリックで閉じる', async () => {
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    overlay()!.click()
    await tick()
    expect(lightboxState.value.show).toBe(false)
  })

  it('画像コンテンツ内クリックは stopPropagation で閉じない', async () => {
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    content()!.click()
    await tick()
    expect(lightboxState.value.show).toBe(true)
    expect(overlay()).not.toBeNull()
  })

  it('閉じるボタン（.lightbox-close）クリックで閉じられる', async () => {
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    target.querySelector<HTMLButtonElement>('.lightbox-close')!.click()
    await tick()
    expect(lightboxState.value.show).toBe(false)
    expect(overlay()).toBeNull()
  })
})

describe('読み込み失敗表示 (#358)', () => {
  it('img onerror で失敗文言と閉じる導線を表示し img を隠す', async () => {
    openLightbox('blob:agasteer/broken', 'broken.png')
    await tick()
    img()!.dispatchEvent(new window.Event('error'))
    await tick()
    expect(img()).toBeNull()
    expect(errorBox()).not.toBeNull()
    expect(errorBox()!.textContent).toContain('media.lightbox.loadFailed')
    expect(errorBox()!.querySelector<HTMLButtonElement>('.lightbox-error-close')).not.toBeNull()
  })

  it('src 差し替えで loadFailed がリセットされる（失敗→別画像で復帰）', async () => {
    openLightbox('blob:agasteer/broken', 'broken.png')
    await tick()
    img()!.dispatchEvent(new window.Event('error'))
    await tick()
    expect(errorBox()).not.toBeNull()
    openLightbox('blob:agasteer/2', 'ok.png')
    await tick()
    expect(errorBox()).toBeNull()
    expect(img()).not.toBeNull()
    expect(img()!.getAttribute('src')).toBe('blob:agasteer/2')
  })

  it('エラー表示中の閉じるボタンにフォーカスがあっても Esc で閉じる (#358 s4)', async () => {
    openLightbox('blob:agasteer/broken', 'broken.png')
    await tick()
    img()!.dispatchEvent(new window.Event('error'))
    await tick()
    const btn = errorBox()!.querySelector<HTMLButtonElement>('.lightbox-error-close')!
    btn.focus()
    // フォーカス内からの Esc は .lightbox-content をバブリングして window に届く
    btn.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await tick()
    expect(lightboxState.value.show).toBe(false)
    expect(overlay()).toBeNull()
  })

  it('エラー表示中の閉じるボタンで閉じられる', async () => {
    openLightbox('blob:agasteer/broken', 'broken.png')
    await tick()
    img()!.dispatchEvent(new window.Event('error'))
    await tick()
    errorBox()!.querySelector<HTMLButtonElement>('.lightbox-error-close')!.click()
    await tick()
    expect(lightboxState.value.show).toBe(false)
    expect(overlay()).toBeNull()
  })
})

describe('背面スクロールロック (#358)', () => {
  it('表示中は body overflow=hidden、close で元に戻る', async () => {
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    expect(document.body.style.overflow).toBe('hidden')
    closeLightbox()
    await tick()
    expect(document.body.style.overflow).toBe('')
  })

  it('unmount（onDestroy）時も body overflow が復元される', async () => {
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    expect(document.body.style.overflow).toBe('hidden')
    if (comp) unmount(comp)
    comp = undefined
    await tick()
    expect(document.body.style.overflow).toBe('')
  })

  it('overflow の previous が非空（auto）の時は close 後にその値へ復元される', async () => {
    document.body.style.overflow = 'auto'
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    expect(document.body.style.overflow).toBe('hidden')
    closeLightbox()
    await tick()
    expect(document.body.style.overflow).toBe('auto')
  })

  it('overflow の previous が非空（scroll）の時は unmount 後もその値へ復元される', async () => {
    document.body.style.overflow = 'scroll'
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    expect(document.body.style.overflow).toBe('hidden')
    if (comp) unmount(comp)
    comp = undefined
    await tick()
    expect(document.body.style.overflow).toBe('scroll')
  })
})

describe('Esc のレイヤリング (#358 S1)', () => {
  it('Modal 同時表示中は Esc でライトボックスを閉じず、Modal が閉じた後の Esc で閉じる', async () => {
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    modalState.value = {
      show: true,
      message: 'confirm?',
      type: 'confirm',
      callback: null,
      position: 'center',
    }
    await tick()
    keydown('Escape')
    await tick()
    // 前面の Modal（z 1000）が残る間、背面ライトボックス（z 900）は閉じない
    expect(lightboxState.value.show).toBe(true)
    expect(overlay()).not.toBeNull()
    expect(modalState.value.show).toBe(true)
    closeModal()
    await tick()
    keydown('Escape')
    await tick()
    expect(lightboxState.value.show).toBe(false)
    expect(overlay()).toBeNull()
  })

  it('Modal 非表示時は従来どおり Esc で閉じる（ガードの誤爆なし）', async () => {
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    expect(modalState.value.show).toBe(false)
    keydown('Escape')
    await tick()
    expect(lightboxState.value.show).toBe(false)
  })
})

describe('フォーカス管理 (#358 S2)', () => {
  it('開時に閉じるボタンへフォーカスが移り、閉時に開く前の要素へ復帰する', async () => {
    const trigger = document.createElement('button')
    trigger.textContent = 'open'
    document.body.appendChild(trigger)
    trigger.focus()
    expect(document.activeElement).toBe(trigger)
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    await flushTimers()
    const closeBtn = target.querySelector<HTMLButtonElement>('.lightbox-close')
    expect(closeBtn).not.toBeNull()
    expect(document.activeElement).toBe(closeBtn)
    closeLightbox()
    await tick()
    await flushTimers()
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
  })

  it('Tab はライトボックス内のフォーカス可能要素で循環する（末尾→先頭）', async () => {
    openLightbox('blob:agasteer/broken', 'broken.png')
    await tick()
    await flushTimers()
    img()!.dispatchEvent(new window.Event('error'))
    await tick()
    const closeBtn = target.querySelector<HTMLButtonElement>('.lightbox-close')!
    const errorClose = errorBox()!.querySelector<HTMLButtonElement>('.lightbox-error-close')!
    // 末尾（エラー側ボタン）で Tab → 先頭（閉じるボタン）へ巻き戻る
    errorClose.focus()
    expect(document.activeElement).toBe(errorClose)
    tabKey(false)
    await tick()
    expect(document.activeElement).toBe(closeBtn)
    // 先頭で Shift+Tab → 末尾へ巻き戻る
    tabKey(true)
    await tick()
    expect(document.activeElement).toBe(errorClose)
  })

  it('Modal 表示中は Tab トラップもライトボックス側で処理しない', async () => {
    const trigger = document.createElement('button')
    trigger.textContent = 'open'
    document.body.appendChild(trigger)
    trigger.focus()
    openLightbox('blob:agasteer/1', 'photo.png')
    await tick()
    await flushTimers()
    modalState.value = {
      show: true,
      message: 'confirm?',
      type: 'confirm',
      callback: null,
      position: 'center',
    }
    await tick()
    // フォーカスを外へ置いても、Modal 表示中はライトボックスのトラップが奪わない
    trigger.focus()
    tabKey(false)
    await tick()
    expect(document.activeElement).toBe(trigger)
    closeModal()
    trigger.remove()
  })
})
