/**
 * 偽のリモート: `GitLabWire`（モデル層 `FakeRemote` を GitLab REST v4 の形に変換する。#380 / #360 PR 8）
 *
 * `GitHubWire` と同じ形（`createXxxWire({ remote, ... })` → `{ fetch, calls, resetCalls }`）で、
 * 同じ `FakeRemote` の上に載る。**読み取り系だけ**（Push の `POST /repository/commits` は PR 9）。
 * アプリが呼ばない経路（`GET /user` など）は、黙って成功にせず `UnhandledRouteError` で落とす
 * （接続テストが `GET /user` を呼ばないことの検査になる）。
 *
 * 失敗時のステータスと本文は、実機プローブ（docs/development/gitlab-probe-results.md）の実測に合わせた:
 * - 404: 本文 `{"message":"404 Branch Not Found"}`・`404 Tree Not Found`（存在しない ref）・
 *   `404 Project Not Found`。空リポは `empty_repo: true`・`default_branch: "main"`・ブランチ 404（C16）
 * - ツリー: ルートが空なら 200 `[]`（C3）。keyset は `Link: <…page_token=…>; rel="next"`（最後のページは `Link` なし。C15）。
 *   `recursive=true` は中間の tree も返す。ブランチ名でもコミット SHA でも読める
 * - 429: `text/plain`・本文 `Rate limit exceeded; …`・`Access-Control-Allow-Origin: *`・`Retry-After` あり
 *   （ブラウザからは読めないので、アプリは読まない。C5）
 * - 403: `{"error":"insufficient_granular_scope","error_description":"…[Repository: Read]."}`（実測）。
 *   故障注入は `failNext(op, 403, 'insufficient_granular_scope')` の形で行う
 * - 実測が無く、形を推測した箇所（アプリは本文を読まない）: 401 の本文（`{"message":"401 Unauthorized"}`）、
 *   blob・ファイル 404 の本文
 *
 * テスト基盤のみ。
 */
import { RemoteError, type FakeRemote, type RemoteOp } from './fake-remote'
import {
  UnhandledRouteError,
  normalizeHeaders,
  parseBody,
  sortKeys,
  type WireCall,
} from './github-wire'

export interface GitLabWireOptions {
  remote: FakeRemote
  /** `namespace/…/project`。他のプロジェクトへのリクエストは 404 */
  project: string
  /** トークン → 端末名。無ければ `unknown` */
  deviceByToken?: Record<string, string>
}

export interface GitLabWire {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  calls: WireCall[]
  resetCalls(): void
}

const API = 'https://gitlab.com/api/v4'
const CORS = { 'Access-Control-Allow-Origin': '*' }

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS, ...extra },
  })
}

function scopeBody(permission = 'Repository: Read') {
  return {
    error: 'insufficient_granular_scope',
    error_description: `Access denied: This operation requires a fine-grained personal access token with the following project permissions: [${permission}].`,
  }
}

function rateLimitResponse(): Response {
  return new Response(
    'Rate limit exceeded; see https://docs.gitlab.com/user/gitlab_com/rate_limits/ for more details',
    {
      status: 429,
      headers: { 'Content-Type': 'text/plain', ...CORS, 'Retry-After': '59' },
    }
  )
}

export function createGitLabWire(options: GitLabWireOptions): GitLabWire {
  const { remote, project } = options
  const deviceByToken = options.deviceByToken ?? {}
  const calls: WireCall[] = []
  let seq = 0

  return {
    calls,
    resetCalls() {
      calls.length = 0
      seq = 0
    },
    async fetch(input, init) {
      const url =
        typeof input === 'string' ? input : input instanceof Request ? input.url : input.toString()
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase()
      const headers = normalizeHeaders(
        init?.headers ?? (input instanceof Request ? input.headers : undefined)
      )
      const rawBody = typeof init?.body === 'string' ? init.body : undefined
      const token = headers['private-token']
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

      const route = matchRoute(method, url, project)
      if (!route) throw new UnhandledRouteError(method, url)

      const { fault, gate } = remote.intercept(route.op)
      if (gate) await gate

      if (fault?.kind === 'fail') {
        call.status = fault.status
        call.fault = `fail ${fault.status}`
        if (fault.status === 403 && fault.message === 'insufficient_granular_scope') {
          return json(403, scopeBody())
        }
        return json(fault.status, { message: fault.message ?? `${fault.status} Injected failure` })
      }
      if (fault?.kind === 'rateLimit') {
        call.status = 429
        call.fault = 'rateLimit'
        return rateLimitResponse()
      }

      const response = execute(remote, route, token)

      if (fault?.kind === 'drop') {
        call.fault = `drop ${fault.mode}`
        if (fault.mode === 'reject') throw new TypeError('Failed to fetch')
        return new Promise<Response>(() => {})
      }
      call.status = response.status
      return response
    },
  }
}

interface Route {
  op: RemoteOp
  params: Record<string, string>
  query: URLSearchParams
  /** ページ分割の次ページ URL を作るための、クエリを除いた URL */
  base: string
}

function matchRoute(method: string, rawUrl: string, project: string): Route | null {
  if (!rawUrl.startsWith(API) || method !== 'GET') return null
  const u = new URL(rawUrl)
  const path = u.pathname.slice('/api/v4'.length)
  const query = u.searchParams
  const base = `${API}${path}`
  const ok = (op: RemoteOp, params: Record<string, string> = {}): Route => ({
    op,
    params,
    query,
    base,
  })
  const m0 = /^\/projects\/([^/]+)(\/.*)?$/.exec(path)
  if (!m0) return null
  // `%2F` を含むプロジェクト名は、URL の解釈では 1 つの段になる
  const id = decodeURIComponent(m0[1])
  const rest = m0[2] ?? ''
  if (id !== project) return ok('otherRepo')
  if (rest === '') return ok('getRepo')
  let m: RegExpExecArray | null
  if ((m = /^\/repository\/branches\/([^/]+)$/.exec(rest))) {
    return ok('getRef', { branch: decodeURIComponent(m[1]) })
  }
  if ((m = /^\/repository\/commits\/([^/]+)$/.exec(rest))) {
    return ok('getCommit', { sha: decodeURIComponent(m[1]) })
  }
  if (rest === '/repository/tree') return ok('getTree')
  if ((m = /^\/repository\/blobs\/([^/]+)\/raw$/.exec(rest))) {
    return ok('getBlob', { sha: decodeURIComponent(m[1]) })
  }
  if ((m = /^\/repository\/files\/([^/]+)\/raw$/.exec(rest))) {
    return ok('getContents', { path: decodeURIComponent(m[1]) })
  }
  return null
}

function execute(remote: FakeRemote, route: Route, token: string | undefined): Response {
  try {
    remote.checkToken(token)
    if (route.op === 'otherRepo') throw new RemoteError('not_found', '404 Project Not Found')
    remote.checkRepo()

    switch (route.op) {
      case 'getRepo':
        return json(200, {
          path_with_namespace: 'fake/repo',
          default_branch: remote.defaultBranch,
          empty_repo: remote.isEmpty(),
          repository_object_format: 'sha1',
        })
      case 'getRef': {
        // 空リポも存在しないブランチも 404（C16）
        let sha: string
        try {
          sha = remote.getRef(route.params.branch)
        } catch (e) {
          if (e instanceof RemoteError) throw new RemoteError('not_found', '404 Branch Not Found')
          throw e
        }
        return json(200, { name: route.params.branch, commit: { id: sha } })
      }
      case 'getCommit': {
        const c = remote.getCommit(route.params.sha)
        return json(200, {
          id: c.sha,
          parent_ids: c.parents,
          committed_date: c.committer.date,
          message: c.message,
        })
      }
      case 'getTree':
        return tree(remote, route)
      case 'getBlob': {
        const bytes = remote.getBlob(route.params.sha)
        return new Response(Buffer.from(bytes), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream', ...CORS },
        })
      }
      case 'getContents': {
        const ref = route.query.get('ref')
        const commitSha = ref ? refToCommit(remote, ref) : null
        if (!commitSha) throw new RemoteError('not_found', '404 Commit Not Found')
        const bytes = remote.readFile(route.params.path, commitSha)
        return new Response(Buffer.from(bytes), {
          status: 200,
          headers: { 'Content-Type': 'text/plain', ...CORS },
        })
      }
      default:
        throw new UnhandledRouteError('GET', route.op)
    }
  } catch (e) {
    if (e instanceof RemoteError) return errorResponse(e)
    throw e
  }
}

/** ref（コミット SHA かブランチ名）をコミット SHA にする。解決できなければ null */
function refToCommit(remote: FakeRemote, ref: string): string | null {
  return remote.hasCommit(ref) ? ref : remote.headOf(ref)
}

/** `GET /repository/tree`。`path` の指定は、アプリが使わないので未対応（PR 11 のメディア一覧で足す） */
function tree(remote: FakeRemote, route: Route): Response {
  if (route.query.has('path')) throw new UnhandledRouteError('GET', 'tree?path')
  const ref = route.query.get('ref')
  if (!ref) throw new UnhandledRouteError('GET', 'tree without ref')
  // ref はブランチ名でもコミット SHA でも読める。解決できなければ 404 `Tree Not Found`（実測）
  const commitSha = refToCommit(remote, ref)
  if (!commitSha) throw new RemoteError('not_found', '404 Tree Not Found')
  const treeSha = remote.resolveTreeish(commitSha)
  let entries = remote.listTree(treeSha).entries
  if (route.query.get('recursive') !== 'true')
    entries = entries.filter((e) => !e.path.includes('/'))
  const perPage = Math.min(Number(route.query.get('per_page') ?? 20), 100)
  const start = Number(route.query.get('page_token') ?? 0)
  const page = entries.slice(start, start + perPage)
  const body = page.map((e) => ({
    id: e.sha,
    name: e.path.split('/').pop(),
    type: e.type,
    path: e.path,
    mode: e.mode,
  }))
  const extra: Record<string, string> = {}
  if (route.query.get('pagination') === 'keyset' && start + perPage < entries.length) {
    const next = new URLSearchParams(route.query)
    next.set('page_token', String(start + perPage))
    extra.Link = `<${route.base}?${next.toString()}>; rel="next"`
  }
  return json(200, body, extra)
}

function errorResponse(e: RemoteError): Response {
  switch (e.code) {
    case 'unauthorized':
      return json(401, { message: '401 Unauthorized' })
    case 'not_found':
      return json(404, { message: e.message.startsWith('404') ? e.message : '404 Not Found' })
    default:
      // Push 系（422・409 など）は PR 9 で GitLab の形（400）を足す
      return json(400, { message: e.message })
  }
}
