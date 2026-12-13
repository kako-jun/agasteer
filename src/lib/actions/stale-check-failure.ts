// #360 T37: stale 判定が取れなかった（check_failed）ために手動 Push を中止するとき、
// 利用者に出すエラー文言とコードを選ぶ。以前は中止せずに下流の送信（pushAllWithTreeAPI）へ流し、
// 送信側が同じ原因で返す文言とコードを見せていた。GitHub の挙動が変わる範囲を最小にするため、
// 中止しても同じ原因には同じ文言・コード・HTTP ステータスを出す（割り当ては送信側のものに揃える。
// 一致は stale-check-failure.parity.test.ts が旧送信側の出力との比較で固定している）。
import type { Settings } from '../types'
import type { RateLimitInfo } from '../api/github/rate-limit'
import { validateSyncSettings } from '../sync/sync-target'

export interface StaleCheckFailureMessage {
  /** i18n キー（translateGitHubMessage に渡す） */
  messageKey: string
  rateLimitInfo?: RateLimitInfo
  /** 旧実装で同じ原因を送信側が返していたコード（バグ報告での切り分け用）。原因不明は E-5003 */
  errorCode: string
  httpStatus?: number
}

/** 原因を特定できない（判定結果が想定外の形）ときの中止。executePush の E-5001〜E-5002 の続き */
export const PUSH_ABORTED_ERROR_CODE = 'E-5003'

/** 原因を特定できないときの文言 */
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
    insufficientScope?: true
  }
  const httpStatus = r.httpStatus
  const ref = r.stage === 'ref'
  // レート制限（GitHub は 403＋制限ヘッダ、GitLab は 429）
  if (r.rateLimitInfo?.isRateLimited) {
    return {
      messageKey: 'github.rateLimited',
      rateLimitInfo: r.rateLimitInfo,
      errorCode: ref ? 'E-1003' : 'E-1001',
      httpStatus,
    }
  }
  if (r.status === 'settings_invalid') {
    const validation = validateSyncSettings(settings)
    return { messageKey: validation.errorKey || 'github.networkError', errorCode: 'E-1018' }
  }
  // HTTP 応答が返った失敗（401・403・404・5xx のすべて）: リポ取得 E-1002、ブランチ取得 E-1005
  if ((r.status === 'auth_error' || r.status === 'network_error') && httpStatus !== undefined) {
    // 権限不足の 403（GitLab だけ）は、同じ E コードのまま固定文言でマニュアルへ誘導する（#384）
    if (r.insufficientScope) {
      return {
        messageKey: 'settings.gitlab.scopeMissing',
        errorCode: ref ? 'E-1005' : 'E-1002',
        httpStatus,
      }
    }
    return ref
      ? { messageKey: 'github.branchFetchFailed', errorCode: 'E-1005', httpStatus }
      : { messageKey: 'github.repoFetchFailed', errorCode: 'E-1002', httpStatus }
  }
  // 通信例外（応答なし）
  if (r.status === 'network_error') {
    return { messageKey: 'github.networkError', errorCode: 'E-1017' }
  }
  return { messageKey: PUSH_ABORTED_CHECK_FAILED_KEY, errorCode: PUSH_ABORTED_ERROR_CODE }
}
