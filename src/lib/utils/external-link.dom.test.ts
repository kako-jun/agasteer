// @vitest-environment jsdom
/**
 * 外部リンクの委譲ハンドラと副作用（#448）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ANDROID_BLANK_CLOSE_DELAY_MS,
  IOS_FALLBACK_DELAY_MS,
  installExternalLinkHandler,
  isLeavingForExternalLink,
  openExternalUrl,
} from './external-link'

const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K)'
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'

const openSpy = vi.fn()
const assignSpy = vi.fn()
let uninstall: () => void

function setEnv(standalone: boolean, userAgent: string) {
  vi.stubGlobal('navigator', { userAgent, maxTouchPoints: 5 })
  window.matchMedia = (() => ({ matches: standalone })) as unknown as typeof window.matchMedia
}

function click(html: string, init: MouseEventInit = {}): MouseEvent {
  document.body.innerHTML = html
  const target = document.body.querySelector('[data-t]') ?? document.body.firstElementChild!
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init })
  target.dispatchEvent(event)
  return event
}

beforeEach(() => {
  vi.useFakeTimers()
  // jsdom の location.assign は差し替えられないので window.location ごと置き換える
  vi.stubGlobal('window', window)
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { href: 'https://agasteer.llll-ll.com/', assign: assignSpy },
  })
  window.open = openSpy
  openSpy.mockReset()
  assignSpy.mockReset()
  uninstall = installExternalLinkHandler(document)
  setEnv(false, ANDROID)
})

afterEach(() => {
  uninstall()
  vi.runAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('委譲ハンドラ', () => {
  it('ブラウザでは別タブ。子要素のクリック・stopPropagation があっても受ける', () => {
    document.addEventListener('click', (e) => e.stopPropagation(), { once: true })
    const event = click('<a href="HTTPS://example.com/x"><span data-t>x</span></a>')
    expect(event.defaultPrevented).toBe(true)
    expect(openSpy).toHaveBeenCalledWith('https://example.com/x', '_blank', 'noopener,noreferrer')
    expect(assignSpy).not.toHaveBeenCalled()
  })

  it.each([
    '<a href="mailto:a@example.com">m</a>',
    '<a href="tel:000">t</a>',
    '<a href="#section">h</a>',
    '<a href="#priority:abc:1">p</a>',
    '<a href="blob:https://agasteer.llll-ll.com/1" download="a.zip">d</a>',
    '<a href="/" data-internal-link>title</a>',
    '<a>no href</a>',
  ])('対象外は触らない: %s', (html) => {
    const event = click(html)
    expect(event.defaultPrevented).toBe(false)
    expect(openSpy).not.toHaveBeenCalled()
    expect(assignSpy).not.toHaveBeenCalled()
  })

  it.each([{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }])(
    '修飾キー・左以外は標準の動きに任せる: %o',
    (init) => {
      const event = click('<a href="https://example.com/">x</a>', init)
      expect(event.defaultPrevented).toBe(false)
      expect(openSpy).not.toHaveBeenCalled()
    }
  )
})

describe('PWA', () => {
  function fakeWindow() {
    return { opener: window as unknown, location: { href: 'about:blank' }, close: vi.fn() }
  }

  it('Android は別ウィンドウに intent を渡し、今の画面は遷移させない', () => {
    setEnv(true, ANDROID)
    const win = fakeWindow()
    openSpy.mockReturnValue(win)
    click('<a href="https://example.com/">x</a>')
    expect(openSpy).toHaveBeenCalledWith('about:blank', '_blank')
    expect(win.opener).toBeNull()
    expect(win.location.href).toMatch(/^intent:\/\/example\.com\/#Intent;/)
    expect(assignSpy).not.toHaveBeenCalled()
    expect(isLeavingForExternalLink()).toBe(false)
  })

  it('Android は about:blank のままの別ウィンドウを閉じる', () => {
    setEnv(true, ANDROID)
    const win = fakeWindow()
    openSpy.mockReturnValue(win)
    openExternalUrl('https://example.com/')
    win.location.href = 'about:blank' // 外に渡ると遷移は起きない
    vi.advanceTimersByTime(ANDROID_BLANK_CLOSE_DELAY_MS)
    expect(win.close).toHaveBeenCalledTimes(1)
  })

  it('Android は別ウィンドウがリンク先に移動していたら閉じない', () => {
    setEnv(true, ANDROID)
    const win = fakeWindow()
    openSpy.mockReturnValue(win)
    openExternalUrl('https://example.com/')
    win.location.href = 'https://example.com/'
    vi.advanceTimersByTime(ANDROID_BLANK_CLOSE_DELAY_MS)
    expect(win.close).not.toHaveBeenCalled()
  })

  it('Android で別ウィンドウが開けなければ通常の別タブに戻す', () => {
    setEnv(true, ANDROID)
    openSpy.mockReturnValue(null)
    openExternalUrl('https://example.com/')
    expect(openSpy).toHaveBeenLastCalledWith(
      'https://example.com/',
      '_blank',
      'noopener,noreferrer'
    )
    expect(assignSpy).not.toHaveBeenCalled()
  })

  it('iOS はアプリが裏に回らなければ 1 回だけ window.open に戻す', () => {
    setEnv(true, IPHONE)
    openExternalUrl('https://example.com/')
    openExternalUrl('https://example.com/')
    expect(assignSpy).toHaveBeenLastCalledWith('x-safari-https://example.com/')
    expect(openSpy).not.toHaveBeenCalled()
    expect(isLeavingForExternalLink()).toBe(true)
    vi.advanceTimersByTime(IOS_FALLBACK_DELAY_MS)
    expect(openSpy).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1001)
    expect(isLeavingForExternalLink()).toBe(false)
  })

  it.each(['pagehide', 'blur', 'visibilitychange'])('iOS は %s で離れたら開き直さない', (type) => {
    setEnv(true, IPHONE)
    openExternalUrl('https://example.com/')
    if (type === 'visibilitychange') {
      const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      document.dispatchEvent(new Event(type))
      spy.mockRestore()
    } else {
      window.dispatchEvent(new Event(type))
    }
    vi.advanceTimersByTime(IOS_FALLBACK_DELAY_MS)
    expect(openSpy).not.toHaveBeenCalled()
  })
})
