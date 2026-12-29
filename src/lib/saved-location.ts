/**
 * 最後に見ていた左右の場所（URL のクエリ文字列）の保存（#452）。
 * PWA は start_url（/）から起動するので、URL だけでは起動し直すと場所が失われる。
 */

const STORAGE_KEY = 'agasteer.location'

let applied = false
/** 復元できなかった直後の画面。この間は URL も保存値も更新しない */
let unresolved: string | null = null

export function holdLocation(query: string | null): void {
  unresolved = query
}

export function isLocationHeld(query: string): boolean {
  return query === unresolved
}

export function saveLocation(query: string): void {
  applied = false
  unresolved = null
  try {
    localStorage.setItem(STORAGE_KEY, query)
  } catch {
    // プライベートモード等では保持しない
  }
}

/** 同期先リポを切り替えたときは、古い場所を持ち込まない（#147） */
export function clearSavedLocation(): void {
  applied = false
  unresolved = null
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // 読めない環境では保存もされていない
  }
}

/**
 * 起動時、URL に場所の指定（left / right）が無ければ保存値を URL に反映する。
 * 画面への反映は、データを読み込んだ後の restoreStateFromUrl が行う。
 */
export function applySavedLocation(): void {
  applied = false
  unresolved = null
  const params = new URLSearchParams(window.location.search)
  if (params.has('left') || params.has('right')) return
  let saved: string | null = null
  try {
    saved = localStorage.getItem(STORAGE_KEY)
  } catch {
    return
  }
  if (!saved) return
  window.history.replaceState(window.history.state, '', window.location.pathname + saved)
  applied = true
}

/** いま URL にあるのが保存値か（削除された場所は、親ではなくトップにする） */
export function isSavedLocationApplied(): boolean {
  return applied
}
