/**
 * GitLab のトークンの有効期限の読み取り（#384。設計書 docs/development/gitlab-design.md §1.9・§4.14）
 *
 * `GET /personal_access_tokens/self` の `expires_at`（C9 で形を確認済み）。細粒度のトークンでは
 * `Personal Access Token: Read` が要り、無ければ 403 になるので、そのときは出さないだけ（§1.9）。
 * 接続テストの成功を待たせないよう、5 秒（`TOKEN_EXPIRY_TIMEOUT_MS`）で打ち切る。呼び出し側の `signal` の
 * 打ち切りも受ける。時間切れ・打ち切りも null（接続テストの成功はそのまま。§4.14 の直し 2）
 */

import { GITLAB_API, gitlabGet, type GitLabClient } from './gitlab-http'
import type { RemoteRequestOptions } from './types'

/** トークンの有効期限の読み取りの上限（接続テストの成功を待たせない。§4.14） */
export const TOKEN_EXPIRY_TIMEOUT_MS = 5000
/** 有効期限の形（`YYYY-MM-DD`。月は 01〜12、日は 01〜31 の範囲だけ見る。暦の検査まではしない） */
const TOKEN_EXPIRY_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/

export async function readGitLabTokenExpiry(
  client: GitLabClient,
  options?: RemoteRequestOptions
): Promise<string | null> {
  const outer = options?.signal
  if (outer?.aborted) return null
  // `AbortSignal.timeout`・`AbortSignal.any` は使わない（偽のタイマーに乗らない。media/http.ts と同じやり方）
  const controller = new AbortController()
  const abort = () => controller.abort()
  outer?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, TOKEN_EXPIRY_TIMEOUT_MS)
  // 本文の読みが止まっても待ち続けないよう、打ち切りと競争させる
  const aborted = new Promise<null>((resolve) => {
    controller.signal.addEventListener('abort', () => resolve(null), { once: true })
  })
  try {
    return await Promise.race([
      fetchTokenExpiry(client, { ...options, signal: controller.signal }),
      aborted,
    ])
  } finally {
    clearTimeout(timer)
    outer?.removeEventListener('abort', abort)
  }
}

async function fetchTokenExpiry(
  client: GitLabClient,
  options: RemoteRequestOptions
): Promise<string | null> {
  try {
    const res = await gitlabGet(client, `${GITLAB_API}/personal_access_tokens/self`, options)
    if (!res.ok) return null
    const data: unknown = await res.json()
    const expiresAt = (data as { expires_at?: unknown } | null)?.expires_at
    return typeof expiresAt === 'string' && TOKEN_EXPIRY_DATE.test(expiresAt) ? expiresAt : null
  } catch {
    return null
  }
}
