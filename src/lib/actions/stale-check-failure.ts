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
  /** 旧実装で同じ原因を送信側が返していたコード（バグ報告での切り分け用）。原因不明は E-5003 */
  errorCode: string
  httpStatus?: number
}

/** Push 前のリモート確認が取れず中止した（原因不明）。executePush の E-5001〜E-5002 の続き */
export const PUSH_ABORTED_ERROR_CODE = 'E-5003'

/** 判定できないが、原因の分からない（ネットワーク断など）ときの文言 */
export const PUSH_ABORTED_CHECK_FAILED_KEY = 'toast.pushAbortedCheckFailed'

export function describeStaleCheckFailure(
  reason: unknown,
  settings: Settings
): StaleCheckFailureMessage {
  const r = (reason ?? {}) as {
    status?: string
    httpStatus?: number
    stage?: 'repo' | 'ref'
    rateLimitInfo?: RateLimitInfo
  }
  const httpStatus = r.httpStatus
  // レート制限（GitHub は 403＋制限ヘッダ、GitLab は 429）。旧実装の Push は repo = E-1001、ref = E-1003
  if (r.rateLimitInfo?.isRateLimited) {
    return {
      messageKey: 'github.rateLimited',
      rateLimitInfo: r.rateLimitInfo,
      errorCode: r.stage === 'ref' ? 'E-1003' : 'E-1001',
      httpStatus,
    }
  }
  if (r.status === 'settings_invalid') {
    const validation = validateGitHubSettings(settings)
    return {
      messageKey: validation.errorKey ?? 'github.tokenNotSet',
      errorCode: PUSH_ABORTED_ERROR_CODE,
    }
  }
  // トークン無効は接続テストと同じ E-3002、リポ無しは Pull と同じ E-2001
  if (r.status === 'auth_error') {
    return { messageKey: 'github.invalidToken', errorCode: 'E-3002', httpStatus }
  }
  if (r.status === 'network_error' && httpStatus === 404) {
    return { messageKey: 'github.repoNotFound', errorCode: 'E-2001', httpStatus }
  }
  return {
    messageKey: PUSH_ABORTED_CHECK_FAILED_KEY,
    errorCode: PUSH_ABORTED_ERROR_CODE,
    httpStatus,
  }
}
