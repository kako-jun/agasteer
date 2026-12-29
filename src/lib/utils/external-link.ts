/**
 * 外部リンクを開く唯一の経路（#448）
 *
 * - ブラウザ / PC の PWA: window.open の別タブ
 * - Android の PWA: 空の別ウィンドウに intent://（端末の既定のブラウザ）。今の画面は遷移させない
 * - iOS の PWA: x-safari-https://（非公式。開けなければ window.open）
 *
 * `<a href>` のクリックは installExternalLinkHandler の委譲ハンドラがまとめて受ける。
 * コンポーネント側で個別に開き方を書かない。
 */

export type LinkPlatform = 'browser' | 'android-pwa' | 'ios-pwa'

export interface LinkEnvSource {
  displayModeStandalone: boolean
  navigatorStandalone: boolean
  userAgent: string
  maxTouchPoints: number
}

/** PC の PWA は開き方がブラウザと同じなので 'browser' に含める */
export function detectLinkPlatform(source: LinkEnvSource): LinkPlatform {
  if (!source.displayModeStandalone && !source.navigatorStandalone) return 'browser'
  const ua = source.userAgent
  if (/Android/i.test(ua)) return 'android-pwa'
  // iPadOS はデスクトップ版の UA（Macintosh）を名乗るので、タッチ点数で見分ける
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && source.maxTouchPoints > 1)) {
    return 'ios-pwa'
  }
  return 'browser'
}

/** href を解析し、http(s) ならその URL を返す（大文字のスキームや //host 形式も含む） */
export function parseWebUrl(href: string, base: string): URL | null {
  try {
    const url = new URL(href, base)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

/**
 * Android の intent URL を組み立てる。パッケージは指定しない（既定のブラウザ）。
 * Android は最後の `#` 以降を Intent の指定として読むので、元のハッシュはそのまま残せる。
 */
export function buildAndroidIntentUrl(url: URL): string {
  const rest = url.href.slice(url.protocol.length)
  const scheme = url.protocol.slice(0, -1)
  const fallback = encodeURIComponent(url.href)
  return `intent:${rest}#Intent;scheme=${scheme};S.browser_fallback_url=${fallback};end`
}

export type OpenPlan =
  | { kind: 'window'; url: string }
  | { kind: 'android-intent'; intentUrl: string; fallbackUrl: string }
  | { kind: 'ios-safari'; safariUrl: string; fallbackUrl: string }

export function planExternalOpen(href: string, platform: LinkPlatform, base: string): OpenPlan {
  const url = parseWebUrl(href, base)
  if (!url) return { kind: 'window', url: href }
  if (platform === 'android-pwa') {
    return { kind: 'android-intent', intentUrl: buildAndroidIntentUrl(url), fallbackUrl: url.href }
  }
  if (platform === 'ios-pwa' && url.protocol === 'https:') {
    return { kind: 'ios-safari', safariUrl: `x-safari-${url.href}`, fallbackUrl: url.href }
  }
  return { kind: 'window', url: url.href }
}

/** WebKit がタイマー内の window.open をユーザー操作扱いにするのは約 1 秒まで */
export const IOS_FALLBACK_DELAY_MS = 800
/** これより遅れて発火したタイマーは、アプリが裏で凍結されていた（＝離れた）とみなす */
const IOS_FALLBACK_STALE_MS = 2000
/**
 * intent を渡した空ウィンドウを片付けるまでの時間。
 * ブラウザが自分で読み込む場合、応答が届くまで about:blank のままなので短くしすぎない。
 */
export const ANDROID_BLANK_CLOSE_DELAY_MS = 15000
/** アプリ外へ渡す遷移で beforeunload の警告を出さない時間 */
const LEAVING_WINDOW_MS = 1000

let leavingUntil = 0
let cancelPendingFallback: (() => void) | null = null

/** いま外部アプリへ渡す遷移の最中か（未保存警告を出さない判定に使う） */
export function isLeavingForExternalLink(): boolean {
  return Date.now() < leavingUntil
}

/** ページは残ったまま、URL を OS に渡す */
function handOff(url: string): void {
  leavingUntil = Date.now() + LEAVING_WINDOW_MS
  window.location.assign(url)
}

function openWindow(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer')
}

/** まだ about:blank のままか（リンク先に移動していれば false。別オリジンは参照が例外になる） */
export function isStillBlank(win: { location: { href: string } }): boolean {
  try {
    return win.location.href === 'about:blank'
  } catch {
    return false
  }
}

/**
 * 空の別ウィンドウを開いて、そこで intent URL へ遷移する。
 * 今の画面で遷移すると、ブラウザが自分宛てと判断したときにアプリの画面がリンク先に置き換わる。
 */
function openAndroidIntent(intentUrl: string, fallbackUrl: string): void {
  // noopener を指定すると参照が null になるので、開いた直後に opener を切る
  const win = window.open('about:blank', '_blank')
  if (!win) {
    openWindow(fallbackUrl)
    return
  }
  win.opener = null
  win.location.href = intentUrl
  setTimeout(() => {
    if (isStillBlank(win)) win.close()
  }, ANDROID_BLANK_CLOSE_DELAY_MS)
}

/** 期限内にアプリが裏へ回らなければ window.open で開き直す */
function armIosFallback(fallbackUrl: string): void {
  const startedAt = Date.now()
  const cancel = () => {
    clearTimeout(timer)
    window.removeEventListener('pagehide', cancel)
    window.removeEventListener('blur', cancel)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    cancelPendingFallback = null
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') cancel()
  }
  const timer = setTimeout(() => {
    cancel()
    if (document.visibilityState === 'hidden') return
    if (Date.now() - startedAt > IOS_FALLBACK_STALE_MS) return
    openWindow(fallbackUrl)
  }, IOS_FALLBACK_DELAY_MS)
  window.addEventListener('pagehide', cancel)
  window.addEventListener('blur', cancel)
  document.addEventListener('visibilitychange', onVisibilityChange)
  cancelPendingFallback = cancel
}

function currentPlatform(): LinkPlatform {
  return detectLinkPlatform({
    displayModeStandalone: window.matchMedia?.('(display-mode: standalone)').matches ?? false,
    navigatorStandalone: (navigator as { standalone?: boolean }).standalone === true,
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
  })
}

/**
 * 外部URLをアプリの外（別タブ / 端末のブラウザ）で開く。
 * ユーザー操作のイベント内で同期的に呼ぶこと。
 */
export function openExternalUrl(href: string): void {
  const plan = planExternalOpen(href, currentPlatform(), window.location.href)
  cancelPendingFallback?.()
  switch (plan.kind) {
    case 'window':
      openWindow(plan.url)
      return
    case 'android-intent':
      openAndroidIntent(plan.intentUrl, plan.fallbackUrl)
      return
    case 'ios-safari':
      armIosFallback(plan.fallbackUrl)
      handOff(plan.safariUrl)
      return
  }
}

function handleLinkClick(event: MouseEvent): void {
  // 修飾キー付き・左以外のクリックはブラウザ標準の動きに任せる
  if (event.defaultPrevented || event.button !== 0) return
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return

  const link = (event.target as Element | null)?.closest?.('a, area')
  if (!link) return
  // download は保存、data-internal-link はアプリ内の画面切り替え
  if (link.hasAttribute('download') || link.hasAttribute('data-internal-link')) return
  const href = link.getAttribute('href') ?? link.getAttribute('xlink:href')
  if (!href || href.startsWith('#')) return
  // mailto: / tel: / blob: などは従来どおり
  if (!parseWebUrl(href, window.location.href)) return

  event.preventDefault()
  openExternalUrl(href)
}

/**
 * 全ての `<a href>` の外部リンクを受ける委譲ハンドラ。
 * 途中の stopPropagation に影響されないよう capture で登録する。
 */
export function installExternalLinkHandler(doc: Document = document): () => void {
  doc.addEventListener('click', handleLinkClick, true)
  return () => doc.removeEventListener('click', handleLinkClick, true)
}
