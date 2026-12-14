/**
 * `POST /git/trees` の送信（副作用層・#326）
 *
 * 422 のときだけ、1 回だけ送り直す。tree の作成は ref を動かさないので、送り直してもブランチは変わらない。
 * 送り直す本文は、全エントリ（`base_tree` なし）で送っていたときは同じ内容。`base_tree` ＋差分で送っていたときは、
 * 全エントリ（`retryRequest`）に切り替える（#426。差分が未知の理由で拒否されても、旧方式と同じ結果の tree を作る。
 * できる tree はどちらでも同じ）。422 の原因は未確定。
 */

import { recordDiag } from '../../diagnostics/record'
import type { HostingRequest } from '../hosting'
import { PUSH_TIMEOUT_MS } from '../../sync/constants'
import { classifyTree422, type Tree422Reason } from './tree-error'

/** 422 の応答本文を console に出して分類する。本文が読めなくても例外にしない */
async function inspect422(res: Response): Promise<Tree422Reason> {
  let body = ''
  try {
    body = await res.text()
  } catch (e) {
    console.warn('POST /git/trees returned 422 (failed to read body):', e)
    return 'unreadable'
  }
  console.warn('POST /git/trees returned 422:', body)
  return classifyTree422(body)
}

/**
 * tree を作成し、最後に受け取った応答を返す。失敗の判定は呼び出し側で行う
 * （422 の応答は本文を読み終えているので、呼び出し側は status と headers だけを使う）。
 *
 * @param request provider.createTree() で組み立てたリクエスト（url・headers・body）
 * @param retryRequest 送り直しに使うリクエスト。省略時は `request` と同じ内容を送り直す。
 *   `base_tree` ＋差分の本文のときに、全エントリの本文を渡す（#426）
 * @param pushStartedAt Push の開始時刻。Push 全体のタイムアウトを過ぎていたら送り直さない。
 *   送り直した tree の作成成功が、タイムアウト後に届いた場合は、1 回目の 422 を返して
 *   commit に進ませない（UI は応答待ちをやめてロックを解除しているため、再試行で
 *   通った分を ref の更新まで進めない）
 */
export async function postTreeWithRetry(
  request: HostingRequest,
  pushStartedAt: number,
  retryRequest?: HostingRequest
): Promise<Response> {
  const first = await fetch(request.url, request.init)
  if (first.status !== 422) return first
  const reason = await inspect422(first)

  if (Date.now() - pushStartedAt >= PUSH_TIMEOUT_MS) {
    recordDiag('tree-unprocessable', { reason, retry: 'skipped' })
    return first
  }

  // 送り直しを全エントリに切り替えたことを残す（同じ内容の送り直しでは付けない）
  const retryBody = retryRequest ? { retryBody: 'full' as const } : {}
  const again = retryRequest ?? request
  let second: Response
  try {
    second = await fetch(again.url, again.init)
  } catch (e) {
    recordDiag('tree-unprocessable', { reason, retry: 'rejected', ...retryBody })
    throw e
  }
  const retryReason = second.status === 422 ? await inspect422(second) : undefined
  const expired = second.ok && Date.now() - pushStartedAt >= PUSH_TIMEOUT_MS
  recordDiag('tree-unprocessable', {
    reason,
    retry: expired ? 'expired' : second.ok ? 'success' : 'failed',
    retryStatus: second.status,
    retryReason,
    ...retryBody,
  })
  return expired ? first : second
}
