/**
 * 起動直後（同期先がまだ設定から反映されていない間）の既定は GitHub（#379）
 *
 * `app-state` の `$effect` が `setI18nProvider` を呼ぶ前に見える値。GitHub の利用者に見える
 * 文字列が変わらないことの土台なので、`setI18nProvider` を一度も呼ばずに確かめる
 * （モジュールを読み込み直して、他のテストが残した状態を持ち込まない）。
 */
import { describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'

describe.each([
  ['ja', 'GitHub連携'],
  ['en', 'GitHub Integration'],
] as const)('既定の同期先名（%s）', (lang, expected) => {
  it('setI18nProvider を呼ばなくても GitHub が差し込まれる', async () => {
    vi.resetModules()
    const { providerName } = await import('./provider-name')
    const { _, initI18n } = await import('./index')
    await initI18n(lang)
    expect(get(providerName as never)).toBe('GitHub')
    expect(get(_)('settings.github.title')).toBe(expected)
  })
})
