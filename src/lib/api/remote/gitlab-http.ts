/**
 * GitLab の REST の共通部品（#360）。読み取り（`gitlab-remote.ts`）と Push の送信（`gitlab-commit.ts`）が共有する
 *
 * - リクエストは `PRIVATE-TOKEN` だけを付ける（preflight の許可を実測済み）。GET に Content-Type は付けない
 * - リダイレクトは追わない（`redirect: 'error'`。`PRIVATE-TOKEN` を別ホストへ送らない。#383 PR 11b）
 * - レート制限は 429 のみ。待ち時間（`Retry-After`）はブラウザから読めないので 60 秒固定（C5）
 * - 403 `insufficient_granular_scope` は `insufficientScope` で印を付ける（権限名は取り出さない）
 * - URL の部品（API の根・プロジェクトの URL・keyset の次ページ）は `gitlab-url.ts`（メディアの窓口が同期の本体の型を
 *   読み込まずに使えるよう、import の無いファイルに分けた。#383 PR 11b）
 */

import type { RateLimitInfo } from '../github/rate-limit'
import type { RemoteFailure, RemoteRequestOptions } from './types'
import { GITLAB_REDIRECT } from './gitlab-url'

export {
  GITLAB_API,
  GITLAB_REDIRECT,
  gitlabProjectUrl,
  isGitLabApiUrl,
  nextLink,
} from './gitlab-url'

/**
 * 429 のときの待ち秒数（`Retry-After` はブラウザから読めない。C5）。レート制限のエラーの「約 60 秒」と、
 * 本文の取得で 1 回だけ待つ時間（`gitlab-bulk.ts`。#382）の両方に使う。PR 13 の実測で見直す
 */
export const GITLAB_RATE_LIMIT_WAIT_SECONDS = 60

/** 1 つのプロジェクトへのリクエストに要るもの */
export interface GitLabClient {
  /** `https://gitlab.com/api/v4/projects/<エンコードしたパス>` */
  readonly projectUrl: string
  readonly token: string
}

export function gitlabGet(
  client: GitLabClient,
  url: string,
  options?: RemoteRequestOptions
): Promise<Response> {
  // `duringPush`（GitHub の共有ヘッダの都合）は GitLab では意味を持たない
  return fetch(url, {
    method: 'GET',
    headers: { 'PRIVATE-TOKEN': client.token },
    redirect: GITLAB_REDIRECT,
    ...(options?.cache ? { cache: options.cache } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  })
}

/** 成功でない応答を、正規化した失敗にする */
export async function gitlabFailure(res: Response): Promise<RemoteFailure> {
  if (res.status === 429) {
    const rateLimitInfo: RateLimitInfo = {
      isRateLimited: true,
      remainingSeconds: GITLAB_RATE_LIMIT_WAIT_SECONDS,
    }
    return { kind: 'http', httpStatus: 429, rateLimitInfo }
  }
  if (res.status === 403 && (await isInsufficientScope(res))) {
    return { kind: 'http', httpStatus: 403, insufficientScope: true }
  }
  return { kind: 'http', httpStatus: res.status }
}

/** 権限不足の 403 か（本文の `error` が `insufficient_granular_scope`。C9・実測） */
async function isInsufficientScope(res: Response): Promise<boolean> {
  try {
    const body = await res.clone().json()
    return body?.error === 'insufficient_granular_scope'
  } catch {
    return false
  }
}
