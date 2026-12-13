/**
 * 接続テストの結果のトースト（#384 PR 12b・設計書 §1.9・§3.3）。
 * GitLab のトークンの有効期限は、接続テストが成功し、読めたときだけ結果に添える。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  testGitHubConnection: vi.fn(),
  showPullToast: vi.fn(),
}))

vi.mock('../stores', () => ({ settings: { value: { repoName: 'https://gitlab.com/g/p' } } }))
vi.mock('../ui', () => ({ showPullToast: mocks.showPullToast }))
vi.mock('../app-state.svelte', () => ({ appState: { isTesting: false } }))
vi.mock('../api', () => ({
  testGitHubConnection: mocks.testGitHubConnection,
  // 翻訳は素通し（キーをそのまま返す）
  translateGitHubMessage: (message: string) => message,
}))
vi.mock('../i18n', async () => {
  const { readable } = await import('svelte/store')
  const t = (key: string, opts?: { values?: Record<string, string> }) =>
    opts?.values ? `${key}(${JSON.stringify(opts.values)})` : key
  return { _: readable(t) }
})

import { handleTestConnection } from './git-connection'

beforeEach(() => {
  mocks.showPullToast.mockReset()
  mocks.testGitHubConnection.mockReset()
})

describe('handleTestConnection のトースト', () => {
  it('期限が読めたら、成功の文言と期限を 1 つの翻訳キーでつないで少し長く出す', async () => {
    mocks.testGitHubConnection.mockResolvedValue({
      success: true,
      message: 'github.connectionOk',
      tokenExpiresAt: '2027-03-01',
    })
    await handleTestConnection()
    expect(mocks.showPullToast).toHaveBeenCalledTimes(1)
    expect(mocks.showPullToast).toHaveBeenCalledWith(
      'settings.gitlab.tokenExpires({"message":"github.connectionOk","date":"2027-03-01"})',
      'success',
      4000
    )
  })

  it('期限が無ければ今までどおり（GitHub の結果は変わらない）', async () => {
    mocks.testGitHubConnection.mockResolvedValue({ success: true, message: 'github.connectionOk' })
    await handleTestConnection()
    expect(mocks.showPullToast).toHaveBeenCalledWith('github.connectionOk', 'success')
  })

  it('失敗のときは期限を添えない', async () => {
    mocks.testGitHubConnection.mockResolvedValue({
      success: false,
      message: 'settings.gitlab.invalidToken',
      tokenExpiresAt: '2027-03-01',
    })
    await handleTestConnection()
    expect(mocks.showPullToast).toHaveBeenCalledWith('settings.gitlab.invalidToken', 'error')
  })
})
