/**
 * GitLab の本文のまとめ取りと、429 の 1 回の待ち（#382・#360 PR 10。設計書 gitlab-design.md §1.6・§4.10）
 *
 * - まとめ取り: 取る本文が `GITLAB_ARCHIVE_THRESHOLD` 件を超えたら、`archive.zip?sha=<コミット>&path=<範囲>` を
 *   1 回読み、展開した各ファイルの blob SHA が tree と一致したものだけを使う（純粋層は `gitlab-archive.ts`）。
 *   zip の失敗（429 を含む。アーカイブも 1 件ずつと共通の 1 分 100 回の枠）・形の想定外・SHA の不一致は、1 件ずつの raw blob に落とす
 * - 429 の待ち: 本文の 1 件ずつの取得で 429 を受けたら、`GITLAB_RATE_LIMIT_WAIT_MS` 待って 1 回だけ取り直す。
 *   待ちは 1 つの `GitLabRemote`（1 回の Pull）につき 1 回まで。待ちのあとに送った取得の 429 は、そのまま
 *   レート制限の失敗にする（今と同じ「約 1 分」のエラー）。待つのは Pull（リーフ・アーカイブ）だけで、
 *   競合比較のスナップショット（`waitOnRateLimit: false`）は待たずにすぐ失敗を返す（比較には 20 秒の時間上限が
 *   あり、60 秒待つと必ず打ち切りに負けるため）。stale 判定・Push の単発のリクエストと、metadata.json の
 *   単発の読み取りは、この窓口を通らないので待たない
 */

import { GITLAB_RATE_LIMIT_WAIT_SECONDS, gitlabGet, type GitLabClient } from './gitlab-http'
import { recordDiag } from '../../diagnostics/record'
import { extractArchive, matchArchiveBlobs } from './gitlab-archive'
import {
  isRateLimitedFailure,
  type BlobBatch,
  type BlobBatchRequest,
  type BlobScope,
  type ReadBlobResult,
  type RemoteFailure,
  type RemoteRequestOptions,
} from './types'

/** 本文がこの件数を超えたら、まとめ取り（アーカイブ）にする（PR 13 の実測で見直す） */
export const GITLAB_ARCHIVE_THRESHOLD = 30
/** 429 を受けたときに待つ時間（`Retry-After` はブラウザから読めない。C5。PR 13 の実測で見直す） */
export const GITLAB_RATE_LIMIT_WAIT_MS = GITLAB_RATE_LIMIT_WAIT_SECONDS * 1000

/** まとめ取りの `path`（リポジトリ内の範囲） */
export const SCOPE_PATHS: Record<BlobScope, string> = {
  notes: '.agasteer/notes',
  archive: '.agasteer/archive',
}

/** 待ち。テストで差し替えられるように注入する。`signal` が打ち切られたら reject する */
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError')
}

/** `setTimeout` の待ち（`vi.useFakeTimers` で進められる） */
export const defaultSleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal))
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal!))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

/** 共有の待ちを、自分の `signal` が打ち切られるまで待つ */
function untilDone(wait: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return wait
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    wait.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      }
    )
  })
}

function isRateLimitedResult(r: { kind: string }): boolean {
  const failure = (r as { failure?: RemoteFailure }).failure
  return r.kind === 'failed' && failure !== undefined && isRateLimitedFailure(failure)
}

/**
 * 429 の 1 回の待ち。並列の取得が同じ待ちを共有する。
 * - 最初の 429: 待ちを始め、終わったら取り直す
 * - 待っている間の 429・待っている間に始まる取得: 同じ待ちが終わるのを待ってから取り直す・送る
 * - 待ちが終わる前に送っていた取得の 429: 待たずに 1 回だけ取り直す（待ちの前の窓の分）
 * - 待ちが終わったあとに送った取得の 429: 取り直さない（レート制限の失敗のまま）
 * - 打ち切り: 共有の待ちは `signal` に縛らず、いつも `waitMs` で終わる。呼び出しごとの `signal` は、その呼び出しの
 *   待つ部分（`untilDone`）だけを打ち切る。打ち切った呼び出しだけが reject し、同じ待ちを共有するほかの呼び出しは
 *   続く。打ち切りは待ちが終わったことにならない（ほかの呼び出しが 60 秒より早く取り直すことはない）。
 *   取り直しの前に自分の `signal` が打ち切られていたら、取り直さずに投げる
 */
export class RateLimitRetry {
  private wait: Promise<void> | null = null
  private started = false
  /** 終わった待ちの数（0 か 1） */
  private finished = 0

  constructor(
    private readonly sleep: Sleep,
    private readonly waitMs: number = GITLAB_RATE_LIMIT_WAIT_MS
  ) {}

  /** 待ちを使ったか（テスト・診断用） */
  get used(): boolean {
    return this.started
  }

  async run<T extends { kind: string }>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.wait) await untilDone(this.wait, signal)
    const sentAfter = this.finished
    const first = await fn()
    if (!isRateLimitedResult(first)) return first
    if (!this.started) {
      this.started = true
      // 最初に 429 を受けた呼び出しの `signal` には縛らない（打ち切っても、ほかの呼び出しの待ちは 60 秒続く）
      this.wait = this.sleep(this.waitMs).finally(() => {
        this.wait = null
        this.finished++
      })
    }
    if (this.wait) await untilDone(this.wait, signal)
    else if (sentAfter === this.finished) return first
    if (signal?.aborted) throw abortError(signal)
    return fn()
  }
}

/**
 * まとめ取り: zip を 1 回読み、blob SHA が一致した本文を blob SHA → バイト列で返す。
 * 失敗（http・通信・zip の形）は空の Map（全部 1 件ずつに落とす）。打ち切り（`signal`）だけは投げる
 */
export async function fetchArchiveBlobs(
  client: GitLabClient,
  request: BlobBatchRequest,
  options?: RemoteRequestOptions
): Promise<Map<string, Uint8Array>> {
  const scopePath = SCOPE_PATHS[request.scope]
  const wantedPaths = new Set(request.files.map((f) => f.path))
  const url =
    `${client.projectUrl}/repository/archive.zip?sha=${encodeURIComponent(request.commitSha)}` +
    `&path=${encodeURIComponent(scopePath)}`
  const wanted = new Set(request.files.map((f) => f.sha)).size
  const base = { scope: request.scope, wanted }
  try {
    const res = await gitlabGet(client, url, options)
    if (!res.ok) {
      recordDiag('archive-fetch', {
        ...base,
        result: 'http-failed',
        httpStatus: res.status,
        rateLimited: res.status === 429,
      })
      console.warn(
        `GitLab archive.zip failed (status ${res.status}${res.status === 429 ? ', rate limited' : ''}); fetching one by one`
      )
      return new Map()
    }
    const extracted = await extractArchive(
      new Uint8Array(await res.arrayBuffer()),
      scopePath,
      wantedPaths
    )
    if (!extracted) {
      recordDiag('archive-fetch', { ...base, result: 'unreadable', httpStatus: res.status })
      console.warn('GitLab archive.zip is unreadable; fetching one by one')
      return new Map()
    }
    const matched = await matchArchiveBlobs(extracted, request.files)
    recordDiag('archive-fetch', {
      ...base,
      result: 'ok',
      httpStatus: res.status,
      extracted: extracted.size,
      matched: matched.size,
    })
    return matched
  } catch (e) {
    if (options?.signal?.aborted) throw e
    recordDiag('archive-fetch', { ...base, result: 'exception' })
    console.warn('GitLab archive.zip failed; fetching one by one:', e)
    return new Map()
  }
}

/** 取る本文の数（同じ blob SHA は 1 つ） */
function distinctCount(files: { sha: string }[]): number {
  return new Set(files.map((f) => f.sha)).size
}

/**
 * GitLab 版の `BlobBatch`。まとめ取りで得た本文は通信せずに返し、残りは `readOne`（raw blob）で読む。
 * `request.waitOnRateLimit` が false でなければ（Pull）、`retry`（429 の 1 回の待ち）で包む。
 * false（競合比較のスナップショット）なら包まず、429 はそのままレート制限の失敗として返す
 */
export async function openGitLabBlobBatch(params: {
  client: GitLabClient
  request: BlobBatchRequest
  options?: RemoteRequestOptions
  retry: RateLimitRetry
  readOne: (sha: string) => Promise<ReadBlobResult>
}): Promise<BlobBatch> {
  const { client, request, options, retry, readOne } = params
  const prefetched =
    distinctCount(request.files) > GITLAB_ARCHIVE_THRESHOLD
      ? await fetchArchiveBlobs(client, request, options)
      : new Map<string, Uint8Array>()
  const waitOnRateLimit = request.waitOnRateLimit !== false
  const readBytes = async (file: { sha: string }): Promise<ReadBlobResult> => {
    const hit = prefetched.get(file.sha)
    if (hit) return { kind: 'ok', bytes: hit }
    if (!waitOnRateLimit) return readOne(file.sha)
    return retry.run(() => readOne(file.sha), options?.signal)
  }
  return {
    readBytes,
    readText: async (file) => {
      const blob = await readBytes(file)
      if (blob.kind === 'failed') return blob
      return { kind: 'ok', text: new TextDecoder().decode(blob.bytes) }
    },
  }
}
