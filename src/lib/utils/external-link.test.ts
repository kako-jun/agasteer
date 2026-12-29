import { describe, expect, it } from 'vitest'
import {
  buildAndroidIntentUrl,
  detectLinkPlatform,
  isStillBlank,
  parseWebUrl,
  planExternalOpen,
  type LinkEnvSource,
} from './external-link'

const BASE = 'https://agasteer.llll-ll.com/?left=a'
const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/130 Mobile'
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15'
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130'

function env(overrides: Partial<LinkEnvSource>): LinkEnvSource {
  return {
    displayModeStandalone: true,
    navigatorStandalone: false,
    userAgent: WINDOWS,
    maxTouchPoints: 0,
    ...overrides,
  }
}

describe('detectLinkPlatform', () => {
  it('standalone でなければ UA に関係なく browser', () => {
    for (const userAgent of [ANDROID, IPHONE, WINDOWS]) {
      expect(detectLinkPlatform(env({ displayModeStandalone: false, userAgent }))).toBe('browser')
    }
  })

  it('standalone の Android / iPhone / iPad(デスクトップUA) を見分ける', () => {
    expect(detectLinkPlatform(env({ userAgent: ANDROID }))).toBe('android-pwa')
    expect(detectLinkPlatform(env({ userAgent: IPHONE }))).toBe('ios-pwa')
    expect(detectLinkPlatform(env({ userAgent: MAC, maxTouchPoints: 5 }))).toBe('ios-pwa')
    expect(
      detectLinkPlatform(
        env({ displayModeStandalone: false, navigatorStandalone: true, userAgent: IPHONE })
      )
    ).toBe('ios-pwa')
  })

  it('PC の PWA は browser と同じ扱い', () => {
    expect(detectLinkPlatform(env({ userAgent: WINDOWS }))).toBe('browser')
    expect(detectLinkPlatform(env({ userAgent: MAC }))).toBe('browser')
  })
})

describe('parseWebUrl', () => {
  it('大文字のスキーム・//host・相対パスを http(s) と判定する', () => {
    expect(parseWebUrl('HTTP://Example.COM/A', BASE)?.href).toBe('http://example.com/A')
    expect(parseWebUrl('//example.com/x', BASE)?.href).toBe('https://example.com/x')
    expect(parseWebUrl('other.md', BASE)?.href).toBe('https://agasteer.llll-ll.com/other.md')
  })

  it('http(s) 以外と壊れた URL は null', () => {
    for (const href of ['mailto:a@example.com', 'tel:0', 'blob:https://x/1', 'javascript:1']) {
      expect(parseWebUrl(href, BASE)).toBeNull()
    }
    expect(parseWebUrl('http://[', BASE)).toBeNull()
  })
})

describe('buildAndroidIntentUrl', () => {
  it('クエリ・ハッシュ・ポートを保ち、fallback を全体エンコードする', () => {
    const url = new URL('https://example.com:8443/a%20b?q=1&r=2;3#sec')
    const intent = buildAndroidIntentUrl(url)
    expect(intent).toBe(
      'intent://example.com:8443/a%20b?q=1&r=2;3#sec#Intent;scheme=https;' +
        'S.browser_fallback_url=https%3A%2F%2Fexample.com%3A8443%2Fa%2520b%3Fq%3D1%26r%3D2%3B3%23sec;end'
    )
    expect(intent).not.toContain('package=')
    const fallback = intent.match(/S\.browser_fallback_url=([^;]*);end$/)![1]
    expect(decodeURIComponent(fallback)).toBe(url.href)
    // Android は最後の # 以降を Intent の指定として読む
    expect(intent.slice(0, intent.lastIndexOf('#'))).toBe(
      'intent://example.com:8443/a%20b?q=1&r=2;3#sec'
    )
  })

  it('http は scheme=http、非 ASCII はパーセントエンコード', () => {
    const intent = buildAndroidIntentUrl(new URL('http://example.com/#日本'))
    expect(intent).toContain('intent://example.com/#%E6%97%A5%E6%9C%AC#Intent;scheme=http;')
  })
})

describe('planExternalOpen', () => {
  const url = 'https://example.com/a?b=1#c'

  it('browser は window', () => {
    expect(planExternalOpen(url, 'browser', BASE)).toEqual({ kind: 'window', url })
  })

  it('Android PWA は intent', () => {
    expect(planExternalOpen(url, 'android-pwa', BASE).kind).toBe('android-intent')
  })

  it('iOS PWA の https は x-safari-https、http はそのまま', () => {
    expect(planExternalOpen(url, 'ios-pwa', BASE)).toEqual({
      kind: 'ios-safari',
      safariUrl: `x-safari-${url}`,
      fallbackUrl: url,
    })
    expect(planExternalOpen('http://example.com/', 'ios-pwa', BASE)).toEqual({
      kind: 'window',
      url: 'http://example.com/',
    })
  })

  it('http(s) 以外は素通し', () => {
    expect(planExternalOpen('mailto:a@example.com', 'android-pwa', BASE)).toEqual({
      kind: 'window',
      url: 'mailto:a@example.com',
    })
  })
})

describe('isStillBlank', () => {
  it('about:blank のままなら true、移動していれば false', () => {
    expect(isStillBlank({ location: { href: 'about:blank' } })).toBe(true)
    expect(isStillBlank({ location: { href: 'https://example.com/' } })).toBe(false)
  })

  it('参照が例外（別オリジン・閉じた後）なら false', () => {
    const win = {
      get location(): { href: string } {
        throw new Error('cross-origin')
      },
    }
    expect(isStillBlank(win)).toBe(false)
  })
})
