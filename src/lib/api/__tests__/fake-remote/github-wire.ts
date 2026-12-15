/**
 * 偽のリモート: `GitHubWire`（モデル層 `FakeRemote` を GitHub REST の形に変換する。#374）
 *
 * `fetch` の代わりに差し込める関数を作る。URL・メソッドを見て `FakeRemote` の操作に翻訳し、
 * GitHub の応答の形（JSON・ステータス・ヘッダ）に直す。形はすべて既存のアプリ本体
 * （`github.ts`・`github/pull-base.ts`・`github/snapshot.ts`）が実際に読むものと、
 * `__tests__/fetch-mock.ts` を使う既存の characterization が置いている応答から取った。
 * 推測で足していない。アプリが呼ばない経路（DELETE contents・`POST /user/repos` など）は、
 * 黙って成功にせず `UnhandledRouteError` で落とす（呼び出しが増えたら気づけるように）。
 *
 * 記録（`calls`）: 全リクエストのメソッド・URL・ヘッダ・本文・`cache`・応答ステータスを、
 * リクエストを受けた順に残す。これが通信ゴールデンの素材になる。どの端末のリクエストかは、
 * `Authorization` のトークンから `deviceByToken` で引く。
 *
 * テスト基盤のみ。GitLab 形式は `GitLabWire` として、同じ `FakeRemote` の上に後から載せる。
 */
import {
  EMPTY_TREE_SHA,
  FakeRemote,
  RemoteError,
  abortError,
  awaitGate,
  hangUntilAborted,
  type RemoteOp,
} from './fake-remote'

export class UnhandledRouteError extends Error {
  constructor(method: string, url: string) {
    super(`[github-wire] unhandled route: ${method} ${url}`)
    this.name = 'UnhandledRouteError'
  }
}

export interface WireCall {
  /** 受けた順の通し番号（1 始まり） */
  n: number
  device: string
  method: string
  url: string
  headers: Record<string, string>
  /** `fetch` の `cache` オプション（アプリが `no-store` を付けるのも挙動の一部） */
  cache?: string
  /** JSON として読めれば parse 済み、そうでなければ文字列 */
  body?: unknown
  /** 応答のステータス。応答を返さなかった（drop）ときは null */
  status: number | null
  /** 注入された故障（あれば） */
  fault?: string
}

export interface GitHubWireOptions {
  remote: FakeRemote
  /** `owner/repo`。他の repo へのリクエストは 404 */
  repo: string
  /** トークン → 端末名（ゴールデンの `device`）。無ければ `unknown` */
  deviceByToken?: Record<string, string>
}

export interface GitHubWire {
  /** `vi.stubGlobal('fetch', wire.fetch)` で差し込む */
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  calls: WireCall[]
  /** 記録だけを空にする（モデルの状態は変えない） */
  resetCalls(): void
}

const API = 'https://api.github.com'

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extra },
  })
}

function rateHeaders(remote: FakeRemote, remaining: number): Record<string, string> {
  return {
    'x-ratelimit-limit': '5000',
    'x-ratelimit-remaining': String(remaining),
    'x-ratelimit-reset': String(remote.nowSeconds() + 3600),
  }
}

/** base64 を GitHub の blob API と同じく 60 文字ごとに改行する（アプリは改行を除去して読む） */
function base64Wrapped(bytes: Uint8Array): string {
  const b64 = Buffer.from(bytes).toString('base64')
  return (b64.match(/.{1,60}/g) ?? []).join('\n') + (b64.length ? '\n' : '')
}

export function createGitHubWire(options: GitHubWireOptions): GitHubWire {
  const { remote, repo } = options
  const deviceByToken = options.deviceByToken ?? {}
  const calls: WireCall[] = []
  let seq = 0

  const wire: GitHubWire = {
    calls,
    resetCalls() {
      calls.length = 0
      seq = 0
    },
    async fetch(input, init) {
      // アプリは文字列の URL しか渡さない。`Request` が来ても壊れないよう `.url` / `.method` を使う
      const url =
        typeof input === 'string' ? input : input instanceof Request ? input.url : input.toString()
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase()
      const headers = normalizeHeaders(
        init?.headers ?? (input instanceof Request ? input.headers : undefined)
      )
      // 本文は `init.body` が文字列のときだけ読む（`Request` の本文の非同期な取り出しは非対応。アプリは文字列しか渡さない）
      const rawBody = typeof init?.body === 'string' ? init.body : undefined
      const token = headers.authorization?.replace(/^Bearer /i, '')
      const call: WireCall = {
        n: ++seq,
        device: (token && deviceByToken[token]) || 'unknown',
        method,
        url,
        headers: sortKeys(headers),
        cache: (init as { cache?: string } | undefined)?.cache,
        body: parseBody(rawBody),
        status: null,
      }
      calls.push(call)

      const route = matchRoute(method, url, repo)
      if (!route) throw new UnhandledRouteError(method, url)

      const { fault, gate } = remote.intercept(route.op)
      // #433: 打ち切り（`signal`）は実物の fetch と同じく AbortError。打ち切られたリクエストは反映しない
      const signal = init?.signal
      try {
        if (gate) await awaitGate(gate, signal)
        if (signal?.aborted) throw abortError()
      } catch (e) {
        call.fault = 'aborted'
        throw e
      }

      if (fault?.kind === 'fail') {
        call.status = fault.status
        call.fault = `fail ${fault.status}`
        return json(fault.status, { message: fault.message ?? 'Injected failure' })
      }
      if (fault?.kind === 'rateLimit') {
        call.status = 403
        call.fault = 'rateLimit'
        return json(403, { message: 'API rate limit exceeded' }, rateHeaders(remote, 0))
      }

      const response = execute(remote, route, headers, rawBody, token)

      if (fault?.kind === 'drop') {
        // リクエストは反映済み。応答だけ返さない
        call.fault = `drop ${fault.mode}`
        if (fault.mode === 'reject') throw new TypeError('Failed to fetch')
        return hangUntilAborted(signal)
      }
      call.status = response.status
      return response
    },
  }
  return wire
}

interface Route {
  op: RemoteOp
  /** 経路ごとのパラメータ */
  params: Record<string, string>
  query: URLSearchParams
  method: string
}

function matchRoute(method: string, rawUrl: string, repo: string): Route | null {
  if (!rawUrl.startsWith(API)) return null
  const u = new URL(rawUrl)
  const path = u.pathname
  const query = u.searchParams
  const ok = (op: RemoteOp, params: Record<string, string> = {}): Route => ({
    op,
    params,
    query,
    method,
  })

  if (path === '/user' && method === 'GET') return ok('getUser')
  // リポジトリ名の大文字小文字は区別しない（GitHub と同じ。URL 形式の `Owner/Repo` でも同じ経路になる）
  const prefix = `/repos/${repo}`
  const lowerPath = path.toLowerCase()
  const lowerPrefix = prefix.toLowerCase()
  if (lowerPath === lowerPrefix && method === 'GET') return ok('getRepo')
  if (!lowerPath.startsWith(`${lowerPrefix}/`)) {
    // 別のリポジトリ: 経路は GitHub として正しいので 404 を返す（`getRepo` とは別の操作名なので、
    // `opCounts`・故障注入が混ざらない）
    const other = /^\/repos\/[^/]+\/[^/]+(\/.*)?$/.exec(path)
    if (other) return ok('otherRepo')
    return null
  }
  const rest = path.slice(prefix.length)
  let m: RegExpExecArray | null
  if ((m = /^\/git\/ref\/heads\/(.+)$/.exec(rest)) && method === 'GET')
    return ok('getRef', { branch: decodeURIComponent(m[1]) })
  if ((m = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) && method === 'PATCH')
    return ok('updateRef', { branch: decodeURIComponent(m[1]) })
  if ((m = /^\/git\/commits\/([0-9a-f]+)$/.exec(rest)) && method === 'GET')
    return ok('getCommit', { sha: m[1] })
  if (rest === '/git/commits' && method === 'POST') return ok('createCommit')
  if ((m = /^\/git\/trees\/([0-9a-f]+)$/.exec(rest)) && method === 'GET')
    return ok('getTree', { sha: m[1] })
  if (rest === '/git/trees' && method === 'POST') return ok('createTree')
  if ((m = /^\/git\/blobs\/([0-9a-f]+)$/.exec(rest)) && method === 'GET')
    return ok('getBlob', { sha: m[1] })
  if ((m = /^\/contents\/(.+)$/.exec(rest))) {
    if (method === 'GET') return ok('getContents', { path: decodeURIComponent(m[1]) })
    if (method === 'PUT') return ok('putContents', { path: decodeURIComponent(m[1]) })
  }
  return null
}

function execute(
  remote: FakeRemote,
  route: Route,
  headers: Record<string, string>,
  rawBody: string | undefined,
  token: string | undefined
): Response {
  const rate = rateHeaders(remote, 4999)
  try {
    remote.checkToken(token)
    if (route.op === 'getUser') return json(200, { login: 'fake-user', id: 1 }, rate)
    if (route.op === 'otherRepo') throw new RemoteError('not_found', 'Not Found')
    remote.checkRepo()
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, any>) : {}

    switch (route.op) {
      case 'getRepo':
        return json(
          200,
          {
            name: 'repo',
            full_name: 'fake/repo',
            default_branch: remote.defaultBranch,
            private: true,
          },
          rate
        )
      case 'getRef': {
        const sha = remote.getRef(route.params.branch)
        return json(
          200,
          { ref: `refs/heads/${route.params.branch}`, object: { sha, type: 'commit' } },
          rate
        )
      }
      case 'updateRef':
        remote.updateRef(route.params.branch, String(body.sha), body.force === true)
        return json(
          200,
          {
            ref: `refs/heads/${route.params.branch}`,
            object: { sha: String(body.sha), type: 'commit' },
          },
          rate
        )
      case 'getCommit': {
        const c = remote.getCommit(route.params.sha)
        return json(200, commitJson(c), rate)
      }
      case 'createCommit': {
        const c = remote.createCommit({
          message: String(body.message ?? ''),
          tree: String(body.tree),
          parents: (body.parents as string[]) ?? [],
          author: body.author,
          committer: body.committer,
        })
        return json(201, commitJson(c), rate)
      }
      case 'getTree': {
        const treeSha = remote.resolveTreeish(route.params.sha)
        const { entries, truncated } = remote.listTree(treeSha)
        // 空 tree の取得は 404。根拠はアプリの既存コメントと pull-base の分岐、既存の `fetch-mock` だけで、
        // 実 GitHub では未検証（実機の契約テスト T71〜T77 で突き合わせる）。
        // なお `recursive` クエリは見ず常に再帰一覧を返す（アプリは常に `recursive=1` で呼ぶ）
        if (treeSha === EMPTY_TREE_SHA || entries.length === 0) {
          throw new RemoteError('not_found', 'Not Found')
        }
        return json(200, { sha: treeSha, tree: entries, truncated }, rate)
      }
      case 'createTree': {
        // 応答は `sha` が確か。`tree: []` を返すのは偽の都合で、実 GitHub では未検証（T71〜T77 で突き合わせる）
        // `base_tree` は tree の SHA だけ受ける（アプリは親コミットの tree SHA を送る。#426）
        const sha = remote.createTree(
          body.tree ?? [],
          body.base_tree === undefined ? undefined : String(body.base_tree)
        )
        return json(201, { sha, tree: [], truncated: false }, rate)
      }
      case 'getBlob': {
        const bytes = remote.getBlob(route.params.sha)
        return json(
          200,
          {
            sha: route.params.sha,
            size: bytes.length,
            encoding: 'base64',
            content: base64Wrapped(bytes),
          },
          rate
        )
      }
      case 'getContents': {
        // `ref` はコミットか tree の SHA だけ受ける（ブランチ名・タグ名は解決しない。アプリは SHA で呼ぶ）
        const ref = route.query.get('ref') ?? undefined
        const bytes = remote.readFile(route.params.path, ref)
        const raw = /application\/vnd\.github\.raw/.test(headers.accept ?? '')
        if (raw) {
          return new Response(Buffer.from(bytes), {
            status: 200,
            headers: { 'Content-Type': 'application/vnd.github.raw; charset=utf-8', ...rate },
          })
        }
        const files = remote.files(ref)
        return json(
          200,
          {
            path: route.params.path,
            sha: files.get(route.params.path)?.sha,
            encoding: 'base64',
            content: base64Wrapped(bytes),
          },
          rate
        )
      }
      case 'putContents': {
        // 既存ファイルの更新でも `sha` を要求しない（実 GitHub は 422）。空リポジトリの初期化にしか使わない
        const content = Buffer.from(String(body.content ?? ''), 'base64')
        const commit = remote.putFile(
          route.params.path,
          new Uint8Array(content),
          String(body.message ?? '')
        )
        return json(
          201,
          {
            content: { path: route.params.path, name: route.params.path.split('/').pop() },
            commit: { sha: commit.sha, tree: { sha: commit.tree }, message: commit.message },
          },
          rate
        )
      }
      default:
        throw new UnhandledRouteError(route.method, route.op)
    }
  } catch (e) {
    if (e instanceof RemoteError) return errorResponse(e, rate)
    throw e
  }
}

function errorResponse(e: RemoteError, rate: Record<string, string>): Response {
  switch (e.code) {
    case 'unauthorized':
      return json(401, { message: e.message }, rate)
    case 'not_found':
      return json(404, { message: e.message }, rate)
    case 'empty_repository':
      return json(409, { message: e.message }, rate)
    case 'not_fast_forward':
    case 'unprocessable':
      return json(422, { message: e.message }, rate)
  }
}

function commitJson(c: {
  sha: string
  tree: string
  parents: string[]
  message: string
  author: unknown
  committer: unknown
}) {
  return {
    sha: c.sha,
    message: c.message,
    tree: { sha: c.tree },
    parents: c.parents.map((sha) => ({ sha })),
    author: c.author,
    committer: c.committer,
  }
}

export function normalizeHeaders(raw: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw) return out
  if (raw instanceof Headers) raw.forEach((v, k) => (out[k.toLowerCase()] = v))
  else if (Array.isArray(raw)) for (const [k, v] of raw) out[k.toLowerCase()] = v
  else for (const [k, v] of Object.entries(raw)) out[k.toLowerCase()] = v
  return out
}

export function sortKeys<T>(o: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)))
}

export function parseBody(raw: string | undefined): unknown {
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}
