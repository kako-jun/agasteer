import { settings } from '../stores'
import { showPullToast } from '../ui'
import { testGitHubConnection, translateGitHubMessage } from '../api'
import { appState } from '../app-state.svelte'
import { get } from 'svelte/store'
import { _ } from '../i18n'

/**
 * GitHub接続テスト
 */
export async function handleTestConnection(): Promise<void> {
  const $_ = get(_)
  appState.isTesting = true
  try {
    const result = await testGitHubConnection(settings.value)
    const message = translateGitHubMessage(
      result.message,
      $_,
      result.rateLimitInfo,
      undefined,
      result.errorCode,
      result.httpStatus
    )

    // GitLab のトークンの有効期限は、読めたときだけ結果に添える（§3.3。#384 PR 12b）
    if (result.success && result.tokenExpiresAt) {
      const expires = $_('settings.gitlab.tokenExpires', {
        values: { date: result.tokenExpiresAt },
      })
      showPullToast(`${message} ${expires}`, 'success', 4000)
      return
    }
    showPullToast(message, result.success ? 'success' : 'error')
  } catch (e) {
    showPullToast($_('github.networkError'), 'error')
  } finally {
    appState.isTesting = false
  }
}
