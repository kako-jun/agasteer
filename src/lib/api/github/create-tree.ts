/**
 * `POST /git/trees` の送信（副作用層・#326）
 *
 * 422 のときだけ、同じリクエスト内容で 1 回だけ送り直す。tree の作成は ref を
 * 動かさないので、送り直してもブランチは変わらない。422 の原因は未確定。
 */

import { recordDiag } from '../../diagnostics/record'
import { PUSH_TIMEOUT_MS } from '../../sync/constants'

/** 診断ログに残す 422 の理由（固定分類。応答の文言そのものは記録しない） */
export type Tree422Reason = 'validation-failed' | 'git-rpc' | 'other' | 'unreadable'

/**
 * 422 の応答本文を固定分類にする（純粋関数）。
 * 実際に返る文言は未確認なので、分類は粗くしてある。詳細は console の本文で確認する。
 */
export function classifyTree422(body: string): Tree422Reason {
  let message: unknown
  try {
    message = JSON.parse(body)?.message
  } catch {
    return 'unreadable'
  }
  if (typeof message !== 'string') return 'unreadable'
  if (message === 'Validation Failed') return 'validation-failed'
  if (message.startsWith('GitRPC::')) return 'git-rpc'
  return 'other'
}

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
 * @param pushStartedAt Push の開始時刻。Push 全体のタイムアウトを過ぎていたら送り直さない
 *   （UI は応答待ちをやめてロックを解除しているため、そこから書き込みを進めない）
 */
export async function postTreeWithRetry(
  url: string,
  headers: Record<string, string>,
  body: string,
  pushStartedAt: number
): Promise<Response> {
  const send = () => fetch(url, { method: 'POST', headers, body })

  const first = await send()
  if (first.status !== 422) return first
  const reason = await inspect422(first)

  if (Date.now() - pushStartedAt >= PUSH_TIMEOUT_MS) {
    recordDiag('tree-unprocessable', { reason, retry: 'skipped' })
    return first
  }

  let second: Response
  try {
    second = await send()
  } catch (e) {
    recordDiag('tree-unprocessable', { reason, retry: 'rejected' })
    throw e
  }
  const retryReason = second.status === 422 ? await inspect422(second) : undefined
  recordDiag('tree-unprocessable', {
    reason,
    retry: second.ok ? 'success' : 'failed',
    retryStatus: second.status,
    retryReason,
  })
  return second
}
