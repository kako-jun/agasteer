/**
 * `POST /git/trees` のエラー応答の分類（純粋層・#326）
 *
 * fetch・IO に触れない。送信と再試行は create-tree.ts。
 */

/** 診断ログに残す 422 の理由（固定分類。応答の文言そのものは記録しない） */
export type Tree422Reason = 'validation-failed' | 'git-rpc' | 'other' | 'unreadable'

/**
 * 422 の応答本文を固定分類にする。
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
