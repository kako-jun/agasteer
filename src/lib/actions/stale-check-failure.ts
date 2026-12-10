// #360 T37: stale 判定が取れなかった（check_failed）ために Push を中止するとき、
// 利用者に出すエラー文言を選ぶ。以前は中止せずに下流の送信へ流し、送信側が出す
// 「トークンが無効です」「リポジトリが見つかりません」「LIMIT BREAK!」を見せていた。
// 中止にしてもこれらの文言が変わらないよう、判定結果の HTTP ステータスから同じものを選ぶ。
import type { Settings } from '../types'
import type { RateLimitInfo } from '../api/github/rate-limit'
import { validateGitHubSettings } from '../api/github/http'

export interface StaleCheckFailureMessage {
  /** i18n キー（translateGitHubMessage に渡す） */
  messageKey: string
  rateLimitInfo?: RateLimitInfo
}

/** 判定できないが、原因の分からない（ネットワーク断など）ときの文言 */
export const PUSH_ABORTED_CHECK_FAILED_KEY = 'toast.pushAbortedCheckFailed'

export function describeStaleCheckFailure(
  reason: unknown,
  settings: Settings
): StaleCheckFailureMessage {
  const r = (reason ?? {}) as {
    status?: string
    httpStatus?: number
    rateLimitInfo?: RateLimitInfo
  }
  // レート制限（GitHub は 403＋制限ヘッダ、GitLab は 429）
  if (r.rateLimitInfo?.isRateLimited) {
    return { messageKey: 'github.rateLimited', rateLimitInfo: r.rateLimitInfo }
  }
  if (r.status === 'settings_invalid') {
    const validation = validateGitHubSettings(settings)
    return { messageKey: validation.errorKey ?? 'github.tokenNotSet' }
  }
  if (r.status === 'auth_error') return { messageKey: 'github.invalidToken' }
  if (r.status === 'network_error' && r.httpStatus === 404) {
    return { messageKey: 'github.repoNotFound' }
  }
  return { messageKey: PUSH_ABORTED_CHECK_FAILED_KEY }
}
