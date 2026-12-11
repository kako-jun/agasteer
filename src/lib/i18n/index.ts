import {
  register,
  init,
  getLocaleFromNavigator,
  locale,
  _ as baseFormat,
  isLoading,
  waitLocale,
} from 'svelte-i18n'
import { derived } from 'svelte/store'
import type { Locale } from '../types'
import { providerName } from './provider-name'

// 翻訳ファイルを登録（動的インポート）
register('ja', () => import('./locales/ja.json'))
register('en', () => import('./locales/en.json'))

/**
 * i18nを初期化
 * @param savedLocale - LocalStorageに保存された言語設定（オプション）
 * @returns 初期化完了を待つPromise
 */
export async function initI18n(savedLocale?: Locale): Promise<void> {
  // 保存された設定がある場合はそれを使用
  if (savedLocale) {
    init({
      fallbackLocale: 'en',
      initialLocale: savedLocale,
    })
    await waitLocale(savedLocale)
    return
  }

  // ブラウザの言語設定を取得
  const browserLocale = getLocaleFromNavigator()

  // 日本語（ja, ja-JP）の場合のみ日本語、それ以外は英語
  const detectedLocale: Locale = browserLocale?.startsWith('ja') ? 'ja' : 'en'

  init({
    fallbackLocale: 'en', // 英語にフォールバック
    initialLocale: detectedLocale,
  })

  await waitLocale(detectedLocale)
}

type MessageValues = Record<string, string | number | boolean | Date | null | undefined>
interface MessageObject {
  id: string
  locale?: string
  format?: string
  default?: string
  values?: MessageValues
}
/** svelte-i18n の `MessageFormatter` と同じ形（型が公開されていないので写す） */
export type Translate = (id: string | MessageObject, options?: Omit<MessageObject, 'id'>) => string

/**
 * 翻訳関数 `_`。svelte-i18n の `_` を包み、全メッセージに `provider`（同期先の表示名。
 * `GitHub` / `GitLab`）を**常に**渡す（#379。設計書 §3.4）。呼び出し側ごとに渡し忘れる余地が無い。
 * 呼び出し側が同名の値を渡したときはそちらを優先する。
 * `_` を svelte-i18n から直接 import しない（`i18n-boundary.test.ts` が検査する）。
 */
export const _ = derived([baseFormat, providerName], ([$format, $provider]): Translate => {
  const format = $format as Translate
  const withProvider = (values: MessageValues | undefined): MessageValues => ({
    provider: $provider,
    ...values,
  })
  return (id, options) =>
    typeof id === 'string'
      ? format(id, { ...options, values: withProvider(options?.values) })
      : format({ ...id, values: withProvider(id.values) }, options)
})

// locale, _, isLoading をエクスポート（他のファイルで使用）
export { locale, isLoading }
