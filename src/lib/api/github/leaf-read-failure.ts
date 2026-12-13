/**
 * 本文の読みの失敗のまとめ（純粋関数・#384）
 *
 * Pull（E-2008）とアーカイブのまとめ取り（E-4008）は、本文が 1 件でも読めなければ全体を失敗にする。
 * そのときの文言を、読めなかった本文の失敗から決める:
 * - 権限不足の 403（GitLab の `insufficientScope`）が 1 つでも混ざっていれば、文言は `settings.gitlab.scopeMissing`、
 *   HTTP ステータスはその失敗のもの（複数あれば最後に記録したもの）
 * - それ以外は、呼び出し側の従来の文言（HTTP ステータスは付けない）
 *
 * GitHub の失敗には `insufficientScope` が付かないので、GitHub は常に従来の文言になる。
 */

import type { RemoteFailure } from '../remote'

/** まとめた文言。HTTP ステータスは権限不足のときだけ付く */
export type LeafReadFailureSummary = { message: string } | { message: string; httpStatus: number }

export function summarizeLeafReadFailures(
  failures: readonly RemoteFailure[],
  fallbackMessage: string
): LeafReadFailureSummary {
  let scopeMissingStatus: number | undefined
  for (const failure of failures) {
    if (failure.kind === 'http' && failure.insufficientScope) {
      scopeMissingStatus = failure.httpStatus
    }
  }
  if (scopeMissingStatus === undefined) return { message: fallbackMessage }
  return { message: 'settings.gitlab.scopeMissing', httpStatus: scopeMissingStatus }
}
