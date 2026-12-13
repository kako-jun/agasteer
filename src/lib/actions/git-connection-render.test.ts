// @vitest-environment jsdom
/**
 * 接続テストと同期の失敗の文言を、本物の i18n（ja・en）で描画して確かめる（#384 PR 12b・設計書 §3.4・§4.14）。
 *
 * - `translateGitHubMessage`: GitLab の「無効か期限切れ」「見つからないかアクセス権がない」に E コードと HTTP の状態が付く
 * - `handleTestConnection`: 接続の成功と有効期限が、言語ごとの区切りで 1 文につながる（`{date}`・`{message}` が残らない）
 *
 * 接続テストの通信だけを差し替え、翻訳（`translateGitHubMessage`・`_`）は本物を通す。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import { locale, waitLocale } from 'svelte-i18n'

const mocks = vi.hoisted(() => ({
  testGitHubConnection: vi.fn(),
  showPullToast: vi.fn(),
}))

vi.mock('../stores', () => ({ settings: { value: { repoName: 'https://gitlab.com/g/p' } } }))
vi.mock('../ui', () => ({ showPullToast: mocks.showPullToast }))
vi.mock('../app-state.svelte', () => ({ appState: { isTesting: false } }))
vi.mock('../api', async () => ({
  testGitHubConnection: mocks.testGitHubConnection,
  translateGitHubMessage: (await import('../api/sync-handlers')).translateGitHubMessage,
}))

import { _, initI18n } from '../i18n'
import { setI18nProvider } from '../i18n/provider-name'
import { translateGitHubMessage } from '../api/sync-handlers'
import { handleTestConnection } from './git-connection'

async function useLocale(lang: 'ja' | 'en') {
  await locale.set(lang)
  await waitLocale(lang)
}

beforeAll(async () => {
  await initI18n('en')
  setI18nProvider('gitlab')
})
afterAll(() => setI18nProvider(null))
beforeEach(() => {
  mocks.showPullToast.mockReset()
  mocks.testGitHubConnection.mockReset()
})

describe('translateGitHubMessage × 本物の i18n（GitLab の失敗の文言）', () => {
  it.each([
    ['ja', 'トークンが無効か、有効期限が切れています。 (E-3002/401)'],
    ['en', 'The token is invalid or has expired. (E-3002/401)'],
  ] as const)('%s: invalidToken・E-3002・401', async (lang, expected) => {
    await useLocale(lang)
    expect(
      translateGitHubMessage(
        'settings.gitlab.invalidToken',
        get(_),
        undefined,
        undefined,
        'E-3002',
        401
      )
    ).toBe(expected)
  })

  it.each([
    ['ja', 'リポジトリが見つからないか、アクセス権がありません。 (E-3005/404)'],
    ['en', 'The repository was not found, or you do not have access to it. (E-3005/404)'],
  ] as const)('%s: repoNotFoundOrNoAccess・E-3005・404', async (lang, expected) => {
    await useLocale(lang)
    expect(
      translateGitHubMessage(
        'github.repoNotFoundOrNoAccess',
        get(_),
        undefined,
        undefined,
        'E-3005',
        404
      )
    ).toBe(expected)
  })
})

describe('handleTestConnection のトースト × 本物の i18n', () => {
  it.each([
    ['ja', '接続OK（認証・リポジトリ参照に成功）。トークンの有効期限は 2027-03-01 です。'],
    ['en', 'Connection OK (auth and repo access successful). Token expires on 2027-03-01.'],
  ] as const)('%s: 成功と有効期限が区切りで 1 文につながる', async (lang, expected) => {
    await useLocale(lang)
    mocks.testGitHubConnection.mockResolvedValue({
      success: true,
      message: 'github.connectionOk',
      tokenExpiresAt: '2027-03-01',
    })
    await handleTestConnection()
    expect(mocks.showPullToast).toHaveBeenCalledWith(expected, 'success', 4000)
    const [text] = mocks.showPullToast.mock.calls[0] as [string]
    expect(text).not.toMatch(/\{(date|message)\}/)
  })

  it.each(['ja', 'en'] as const)(
    '%s: 期限が無ければ成功の文言だけ（今までどおり）',
    async (lang) => {
      await useLocale(lang)
      mocks.testGitHubConnection.mockResolvedValue({
        success: true,
        message: 'github.connectionOk',
      })
      await handleTestConnection()
      expect(mocks.showPullToast).toHaveBeenCalledWith(get(_)('github.connectionOk'), 'success')
    }
  )
})
