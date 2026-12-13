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

describe('アイコンの出し分けに使う同期先（#384・§3.5）', () => {
  it('既定は null（認識前）。setI18nProvider で gitlab・null に追従し、表示名は認識前も GitHub', async () => {
    vi.resetModules()
    const { syncProvider, providerName, setI18nProvider } = await import('./provider-name')
    const seen: (string | null)[] = []
    const stop = syncProvider.subscribe((p) => seen.push(p))
    setI18nProvider('gitlab')
    expect(get(providerName as never)).toBe('GitLab')
    setI18nProvider(null)
    expect(get(providerName as never)).toBe('GitHub')
    setI18nProvider(null)
    stop()
    expect(seen).toEqual([null, 'gitlab', null])
  })

  it('Pull/Push の絵は GitLab のときだけ tanuki（同じ枠 900x512）', async () => {
    const { syncIcons, PULL_ICON, PUSH_ICON, GITLAB_PULL_ICON, GITLAB_PUSH_ICON } =
      await import('../ui/icons')
    expect(syncIcons(null)).toEqual({ pull: PULL_ICON, push: PUSH_ICON })
    expect(syncIcons('github')).toEqual({ pull: PULL_ICON, push: PUSH_ICON })
    expect(syncIcons('gitlab')).toEqual({ pull: GITLAB_PULL_ICON, push: GITLAB_PUSH_ICON })
    expect(GITLAB_PUSH_ICON).toContain('viewBox="0 0 900 512"')
  })
})

describe('setI18nProvider の通知（#384）', () => {
  it('null → github では同期先（syncProvider）だけ通知し、表示名（providerName）は通知しない', async () => {
    vi.resetModules()
    const { syncProvider, providerName, setI18nProvider } = await import('./provider-name')
    const providers: (string | null)[] = []
    const names: string[] = []
    const stopP = syncProvider.subscribe((p) => providers.push(p))
    const stopN = providerName.subscribe((n) => names.push(n))
    setI18nProvider('github')
    stopP()
    stopN()
    // 先頭は購読したときの今の値
    expect(providers).toEqual([null, 'github'])
    expect(names).toEqual(['GitHub'])
  })

  it('同じ値を 2 回入れても、2 回目は通知しない', async () => {
    vi.resetModules()
    const { syncProvider, providerName, setI18nProvider } = await import('./provider-name')
    const providers: (string | null)[] = []
    const names: string[] = []
    const stopP = syncProvider.subscribe((p) => providers.push(p))
    const stopN = providerName.subscribe((n) => names.push(n))
    setI18nProvider('gitlab')
    setI18nProvider('gitlab')
    stopP()
    stopN()
    expect(providers).toEqual([null, 'gitlab'])
    expect(names).toEqual(['GitHub', 'GitLab'])
  })
})
