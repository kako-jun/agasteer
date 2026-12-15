/**
 * 偽のリモート: `GitLabWire`（モデル層 `FakeRemote` を GitLab REST v4 の形に変換する。#380 / #360 PR 8）
 *
 * `GitHubWire` と同じ形（`createXxxWire({ remote, ... })` → `{ fetch, calls, resetCalls }`）で、
 * 同じ `FakeRemote` の上に載る。読み取り系（PR 8）と、Push の `POST /repository/commits`（PR 9・#381。操作名は
 * `commitActions`）と、その前に `last_commit_id` を得る `GET /repository/files/:path?ref=`（操作名は `getContents`）。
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
 * - `POST /repository/commits`（C2・C4・C10・C14・C20）: actions を先頭から順に当てる。既にあるパスへの `create` は
 *   400 `A file with this name already exists`、無いパスへの `update`・`delete` は 400 `A file with this name doesn't exist`。
 *   親のどれかが今ファイルのパスへの `create` は、そのファイルがあとの action で消えれば黙って落ちて 201、
 *   消えなければ 400 `13:writing tree …`。今ディレクトリのパスへの `create` は、下のファイルを黙って消してファイルにする。
 *   先頭が `..` のパスは 400 `Path cannot include directory traversal`、途中の `..` は黙って解決する。
 *   空リポジトリへの最初のコミットはブランチを作る（親なし）。応答は 201 `{ id, parent_ids, … }`
 * - `last_commit_id`（C22。実機では未実測。GitLab の実装の文言と順序）: どの action も当てる前に、付いている全 action を
 *   照合する（`Files::MultiService#validate!`）。ブランチの先端でそのパスを最後に変えたコミットと違えば
 *   400 `The file has changed since you started editing it: <path>`（「無い」「既にある」より先に返る）。
 *   先端にそのパスが無ければ照合しない（GitLab は最終コミットが見つからなければ照合で拒否しない。
 *   消されたパスで履歴に最終コミットが見つかる場合の扱いは再現していない）
 * - 最終コミット（`last_commit_id`。`FakeRemote.lastCommitForPath`）は**最初の親だけ**を辿って探す。GitLab の
 *   `last_for_path` は履歴全体（マージの 2 番目以降の親の側も）から探すので、マージコミットを挟む履歴では
 *   値が違いうる（アプリはマージコミットを作らず、テストもマージを積まないので、差は出ない）
 * - `GET /repository/archive.zip?sha=&path=`（C6。#382。操作名は `getArchive`）: `sha` はコミット SHA かブランチ名。
 *   zip の中は `<先頭の 1 段>/<リポジトリ内のフルパス>`。先頭の 1 段は `<project>-<sha>-<sha>-<path の / を - にしたもの>`
 *   （`path` なしは `<project>-<sha>-<sha>`）。ディレクトリのエントリ（末尾 `/`）も入る。`path` の下のファイルだけを入れる。
 *   `archive` の指定で、先頭の 1 段の名前・ファイルの中身の加工（export の加工の再現）・zip 自体の破損を差し込める。
 *   zip の失敗・429 は、ほかの操作と同じ `failNext('getArchive', …)`・`rateLimit('getArchive')` で注入する。
 *   未実測で形を決めた箇所: 存在しない `path`（先頭の 1 段だけの zip を返す）、解決できない `sha`（404）
 * - 実測が無く、形を推測した箇所（アプリは本文を読まない）: 401 の本文（`{"message":"401 Unauthorized"}`）、
 *   blob・ファイル 404 の本文、ブランチの無い空でないプロジェクトへのコミットの 400 の本文
 * - メディア（#383 PR 11b。`media` を渡したときだけ）: ノートと同じ namespace の `{project}-media` を、別の
 *   `FakeRemote` に載せる（故障注入・`opCounts` はメディアの側の `FakeRemote` で行う）。経路はノートと同じ
 *   （`GET /projects/:id`・tree・`files/:path/raw`・`POST /repository/commits`）に、`HEAD /repository/files/:path?ref=`
 *   （操作名は `getContents`。本文なしで 200・404）と `POST /projects`（操作名は `createRepo`）を足した。
 *   `POST /projects` は `namespace_id` がノートのプロジェクトの `namespace.id`、`path` がメディアの最後の段のときだけ
 *   受け、README 付きの最初のコミットを作る（`initialize_with_readme`）。既にあれば 400
 *   `{"message":{"name":["has already been taken"],"path":["has already been taken"]}}`（未実測。アプリは本文を読まない）。
 *   `GET /projects/:id?statistics=true` は `statistics.repository_size` に、保存している全 blob のバイト数を返す
 *   （履歴にしか無いものも含む。実機は遅れて更新される。C12）。ノートの `GET /projects/:id` は `namespace.id` と、そのプロジェクトのパス（`path_with_namespace`）を返す
 *
 * テスト基盤のみ。
 */
import JSZip from 'jszip'
import {
  RemoteError,
  abortError,
  awaitGate,
  hangUntilAborted,
  type FakeRemote,
  type RemoteOp,
} from './fake-remote'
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
  /** ノートのプロジェクトの `namespace.id`（メディアのプロジェクトの作成先。既定 101） */
  namespaceId?: number
  /** メディアのプロジェクト（`{project}-media`）。無ければメディアの経路は 404 */
  media?: GitLabMediaWireOptions
  /** トークン → 端末名。無ければ `unknown` */
  deviceByToken?: Record<string, string>
  /** `archive.zip` の形の差し込み（#382） */
  archive?: GitLabArchiveOptions
}

export interface GitLabMediaWireOptions {
  /** メディアのプロジェクトの中身。作成前は `setRepoExists(false)` にしておく */
  remote: FakeRemote
}

export interface GitLabArchiveOptions {
  /** 先頭の 1 段の名前（既定は実測の形 `<project>-<sha>-<sha>-<path>`）。先頭名を決め打ちしないことの確認用 */
  rootName?: (defaultName: string) => string
  /** ファイルの中身を加工する（`.gitattributes` の export の加工の再現。blob SHA が合わなくなる） */
  transform?: (path: string, bytes: Uint8Array) => Uint8Array
  /** できた zip のバイト列を加工する（zip として読めない応答の再現） */
  mangle?: (zip: Uint8Array) => Uint8Array
}

export interface GitLabWire {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  calls: WireCall[]
  resetCalls(): void
}

const API = 'https://gitlab.com/api/v4'
const CORS = { 'Access-Control-Allow-Origin': '*' }
const DEFAULT_NAMESPACE_ID = 101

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

      const mediaProject = options.media ? `${project}-media` : null
      const route = matchRoute(method, url, project, mediaProject)
      if (!route) throw new UnhandledRouteError(method, url)
      // メディアの経路は、メディアの側の `FakeRemote` で数え、故障を注入する
      const target = route.media && options.media ? options.media.remote : remote

      const { fault, gate } = target.intercept(route.op)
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

      const response = route.media
        ? await executeMedia(remote, options, route, token, rawBody)
        : await execute(
            remote,
            route,
            token,
            rawBody,
            options.archive,
            options.namespaceId,
            project
          )

      if (fault?.kind === 'drop') {
        call.fault = `drop ${fault.mode}`
        if (fault.mode === 'reject') throw new TypeError('Failed to fetch')
        return hangUntilAborted(signal)
      }
      call.status = response.status
      return response
    },
  }
}

interface Route {
  op: RemoteOp
  /** メディアのプロジェクト（`{project}-media`）への経路か */
  media?: boolean
  /** `HEAD` のリクエスト（本文なしの応答） */
  head?: boolean
  params: Record<string, string>
  query: URLSearchParams
  /** ページ分割の次ページ URL を作るための、クエリを除いた URL */
  base: string
}

function matchRoute(
  method: string,
  rawUrl: string,
  project: string,
  mediaProject: string | null
): Route | null {
  if (!rawUrl.startsWith(API) || !['GET', 'POST', 'HEAD'].includes(method)) return null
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
  if (path === '/projects' && method === 'POST') {
    return mediaProject ? { ...ok('createRepo'), media: true } : null
  }
  const m0 = /^\/projects\/([^/]+)(\/.*)?$/.exec(path)
  if (!m0) return null
  // `%2F` を含むプロジェクト名は、URL の解釈では 1 つの段になる
  const id = decodeURIComponent(m0[1])
  const rest = m0[2] ?? ''
  if (mediaProject !== null && id === mediaProject) {
    const route = matchProjectRoute(method, rest, ok)
    return route ? { ...route, media: true } : null
  }
  if (id !== project) return ok('otherRepo')
  return matchProjectRoute(method, rest, ok)
}

/** プロジェクトの中の経路（ノートとメディアで共通） */
function matchProjectRoute(
  method: string,
  rest: string,
  ok: (op: RemoteOp, params?: Record<string, string>) => Route
): Route | null {
  if (method === 'POST') {
    return rest === '/repository/commits' ? ok('commitActions') : null
  }
  if (method === 'HEAD') {
    const m = /^\/repository\/files\/([^/]+)$/.exec(rest)
    return m ? { ...ok('getContents', { path: decodeURIComponent(m[1]) }), head: true } : null
  }
  if (rest === '') return ok('getRepo')
  let m: RegExpExecArray | null
  if ((m = /^\/repository\/branches\/([^/]+)$/.exec(rest))) {
    return ok('getRef', { branch: decodeURIComponent(m[1]) })
  }
  if ((m = /^\/repository\/commits\/([^/]+)$/.exec(rest))) {
    return ok('getCommit', { sha: decodeURIComponent(m[1]) })
  }
  if (rest === '/repository/tree') return ok('getTree')
  if (rest === '/repository/archive.zip') return ok('getArchive')
  if ((m = /^\/repository\/blobs\/([^/]+)\/raw$/.exec(rest))) {
    return ok('getBlob', { sha: decodeURIComponent(m[1]) })
  }
  if ((m = /^\/repository\/files\/([^/]+)\/raw$/.exec(rest))) {
    return ok('getContents', { path: decodeURIComponent(m[1]) })
  }
  if ((m = /^\/repository\/files\/([^/]+)$/.exec(rest))) {
    return ok('getContents', { path: decodeURIComponent(m[1]), meta: 'true' })
  }
  return null
}

function execute(
  remote: FakeRemote,
  route: Route,
  token: string | undefined,
  rawBody: string | undefined,
  archiveOptions: GitLabArchiveOptions | undefined,
  namespaceId: number = DEFAULT_NAMESPACE_ID,
  projectPath = 'fake/repo'
): Response | Promise<Response> {
  try {
    remote.checkToken(token)
    if (route.op === 'otherRepo') throw new RemoteError('not_found', '404 Project Not Found')
    remote.checkRepo()

    switch (route.op) {
      case 'getRepo':
        return json(200, {
          path_with_namespace: projectPath,
          default_branch: remote.defaultBranch,
          empty_repo: remote.isEmpty(),
          repository_object_format: 'sha1',
          namespace: { id: namespaceId, kind: 'group' },
          ...(route.query.get('statistics') === 'true'
            ? { statistics: { repository_size: remote.storedBytes() } }
            : {}),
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
      case 'commitActions':
        return commitActions(remote, rawBody)
      case 'getArchive': {
        // `sha` を解決できなければ 404（未実測）。zip の組み立ては非同期なので、解決はここで済ませる
        const ref = route.query.get('sha')
        const commitSha = ref ? refToCommit(remote, ref) : remote.headOf()
        if (!commitSha) throw new RemoteError('not_found', '404 Not Found')
        return archiveZip(remote, route, commitSha, archiveOptions)
      }
      case 'getContents': {
        const ref = route.query.get('ref')
        const commitSha = ref ? refToCommit(remote, ref) : null
        if (!commitSha) throw new RemoteError('not_found', '404 Commit Not Found')
        if (route.head) return fileHead(remote, route.params.path, commitSha)
        if (route.params.meta) return fileMeta(remote, route.params.path, commitSha)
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

/** 400 の応答（GitLab の Commits API の失敗の形） */
class CommitRejected extends Error {}

/**
 * メディアのプロジェクトへの経路（#383 PR 11b）。`POST /projects` はここで作り、ほかはノートと同じ処理を
 * メディアの `FakeRemote` に向ける（`namespace.id` はノートと同じ namespace）
 */
function executeMedia(
  notes: FakeRemote,
  options: GitLabWireOptions,
  route: Route,
  token: string | undefined,
  rawBody: string | undefined
): Response | Promise<Response> {
  const media = options.media!.remote
  const namespaceId = options.namespaceId ?? DEFAULT_NAMESPACE_ID
  if (route.op !== 'createRepo') {
    return execute(media, route, token, rawBody, undefined, namespaceId, `${options.project}-media`)
  }
  try {
    notes.checkToken(token)
    const body = (rawBody ? JSON.parse(rawBody) : {}) as Record<string, unknown>
    const mediaPath = `${options.project}-media`
    const name = mediaPath.slice(mediaPath.lastIndexOf('/') + 1)
    if (
      body.namespace_id !== namespaceId ||
      body.path !== name ||
      body.visibility !== 'private' ||
      body.initialize_with_readme !== true
    ) {
      throw new UnhandledRouteError('POST', `/projects ${JSON.stringify(body)}`)
    }
    if (media.exists()) {
      return json(400, {
        message: { name: ['has already been taken'], path: ['has already been taken'] },
      })
    }
    media.setRepoExists(true)
    media.initialCommit(
      media.defaultBranch,
      [{ path: 'README.md', content: new TextEncoder().encode(`# ${name}\n`) }],
      'Initial commit'
    )
    return json(201, {
      id: 2,
      path_with_namespace: mediaPath,
      default_branch: media.defaultBranch,
      empty_repo: false,
      visibility: 'private',
      namespace: { id: namespaceId, kind: 'group' },
    })
  } catch (e) {
    if (e instanceof RemoteError) return errorResponse(e)
    throw e
  }
}

/** `HEAD /repository/files/:path?ref=`（本文なし。ある・無いはステータスだけで返る） */
function fileHead(remote: FakeRemote, path: string, commitSha: string): Response {
  const hit = remote.files(commitSha).get(path)
  if (!hit) return new Response(null, { status: 404, headers: CORS })
  return new Response(null, {
    status: 200,
    headers: {
      ...CORS,
      'X-Gitlab-Blob-Id': hit.sha,
      'X-Gitlab-File-Path': path,
      'X-Gitlab-Size': String(remote.getBlob(hit.sha).length),
    },
  })
}

/**
 * `GET /repository/files/:path?ref=`（JSON。`last_commit_id` は、`ref` のコミットから辿って、そのパスを最後に変えたコミット）。
 * 本文（`content`）はアプリが読まないので返さない
 */
function fileMeta(remote: FakeRemote, path: string, commitSha: string): Response {
  const hit = remote.files(commitSha).get(path)
  if (!hit) throw new RemoteError('not_found', '404 File Not Found')
  return json(200, {
    file_name: path.split('/').pop(),
    file_path: path,
    size: remote.getBlob(hit.sha).length,
    encoding: 'base64',
    ref: commitSha,
    blob_id: hit.sha,
    commit_id: commitSha,
    last_commit_id: remote.lastCommitForPath(commitSha, path),
  })
}

interface ActionInput {
  action?: unknown
  file_path?: unknown
  content?: unknown
  encoding?: unknown
  last_commit_id?: unknown
}

/** パスの途中の `.`・`..` を解決する（GitLab は途中の `..` を拒否せず黙って解決する。C10） */
function normalizePath(raw: string): string {
  if (raw === '..' || raw.startsWith('../') || raw.startsWith('/')) {
    throw new CommitRejected('Path cannot include directory traversal')
  }
  const out: string[] = []
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return out.join('/')
}

/**
 * `POST /repository/commits`。actions を今の先端（空リポジトリなら空）のファイル集合に順に当て、
 * 1 コミットを積む。`start_sha`・`start_branch`・`force` は受けない（アプリは付けない）
 */
function commitActions(remote: FakeRemote, rawBody: string | undefined): Response {
  const body = (rawBody ? JSON.parse(rawBody) : {}) as {
    branch?: unknown
    commit_message?: unknown
    actions?: unknown
    start_sha?: unknown
    start_branch?: unknown
    force?: unknown
  }
  if (body.start_sha !== undefined || body.start_branch !== undefined || body.force !== undefined) {
    throw new UnhandledRouteError('POST', 'commits with start_sha/start_branch/force')
  }
  const branch = String(body.branch ?? '')
  const actions = Array.isArray(body.actions) ? (body.actions as ActionInput[]) : []
  const head = remote.headOf(branch)
  try {
    if (!head && !remote.isEmpty()) {
      // 実機では未実測（アプリは既定ブランチにしか送らない）
      throw new CommitRejected('You can only create or edit files when you are on a branch')
    }
    const files = new Map(head ? remote.files(head) : [])
    // 1 周目: 全 action の `last_commit_id` を、どの action も当てる前に照合する（GitLab の
    // `Files::MultiService#validate!` → `validate_file_status!`。照合の拒否は「無い」「既にある」より先に返る）
    for (const a of actions) {
      if (typeof a.last_commit_id !== 'string') continue
      const path = normalizePath(String(a.file_path ?? ''))
      // 先端でそのパスの最終コミットが見つからなければ照合しない（GitLab の `file_has_changed?` は false）
      const last = head ? remote.lastCommitForPath(head, path) : null
      if (last !== null && last !== a.last_commit_id) {
        throw new CommitRejected(`The file has changed since you started editing it: ${path}`)
      }
    }
    // 2 周目: 先頭から順に当てる
    // 親がファイルだったために落とした create（あとでその親が消えなければ 400）
    const dropped: string[] = []
    for (const a of actions) {
      const path = normalizePath(String(a.file_path ?? ''))
      const exists = files.has(path)
      switch (a.action) {
        case 'delete':
          if (!exists) throw new CommitRejected("A file with this name doesn't exist")
          files.delete(path)
          break
        case 'update':
          if (!exists) throw new CommitRejected("A file with this name doesn't exist")
          files.set(path, { mode: files.get(path)!.mode, sha: blobOf(remote, a) })
          break
        case 'create': {
          if (exists) throw new CommitRejected('A file with this name already exists')
          const segs = path.split('/')
          const fileAncestor = segs
            .slice(1)
            .map((_, i) => segs.slice(0, i + 1).join('/'))
            .find((p) => files.has(p))
          if (fileAncestor) {
            dropped.push(fileAncestor)
            break
          }
          // 今ディレクトリのパス: 下のファイルを黙って消して、ファイルにする（C4）
          for (const p of [...files.keys()]) if (p.startsWith(`${path}/`)) files.delete(p)
          files.set(path, { mode: '100644', sha: blobOf(remote, a) })
          break
        }
        default:
          throw new UnhandledRouteError('POST', `commits action ${String(a.action)}`)
      }
    }
    if (dropped.some((p) => files.has(p))) {
      throw new CommitRejected('13:writing tree writing tree: exit status 128.')
    }
    const commit = remote.commitOnBranch(branch, files, String(body.commit_message ?? ''))
    return json(201, {
      id: commit.sha,
      short_id: commit.sha.slice(0, 8),
      title: commit.message,
      message: commit.message,
      parent_ids: commit.parents,
      committed_date: commit.committer.date,
    })
  } catch (e) {
    if (e instanceof CommitRejected) return json(400, { message: e.message })
    throw e
  }
}

/** action の内容から blob を作る（`content` を省くと空ファイル。C20） */
function blobOf(remote: FakeRemote, a: ActionInput): string {
  const content = typeof a.content === 'string' ? a.content : ''
  const bytes =
    a.encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf8')
  return remote.createBlob(new Uint8Array(bytes))
}

/** ref（コミット SHA かブランチ名）をコミット SHA にする。解決できなければ null */
function refToCommit(remote: FakeRemote, ref: string): string | null {
  return remote.hasCommit(ref) ? ref : remote.headOf(ref)
}

/**
 * `GET /repository/archive.zip?sha=&path=`（C6）。zip の中は `<先頭の 1 段>/<リポジトリ内のフルパス>`。
 * 先頭の 1 段は `<project>-<sha>-<sha>[-<path の / を - にしたもの>]`（実測の `Content-Disposition` と同じ名前）
 */
async function archiveZip(
  remote: FakeRemote,
  route: Route,
  commitSha: string,
  options: GitLabArchiveOptions | undefined
): Promise<Response> {
  const scope = route.query.get('path')
  const project = decodeURIComponent(new URL(route.base).pathname.split('/')[4] ?? '')
    .split('/')
    .pop()
  const defaultRoot = `${project}-${commitSha}-${commitSha}${scope ? `-${scope.replace(/\//g, '-')}` : ''}`
  const root = options?.rootName ? options.rootName(defaultRoot) : defaultRoot
  const zip = new JSZip()
  zip.folder(root)
  for (const [path, file] of remote.files(commitSha)) {
    if (scope && !path.startsWith(`${scope}/`)) continue
    const bytes = remote.getBlob(file.sha)
    // jsdom の環境でも JSZip が受け取れる形（Node の Buffer）にする
    zip.file(
      `${root}/${path}`,
      Buffer.from(options?.transform ? options.transform(path, bytes) : bytes)
    )
  }
  let body = await zip.generateAsync({ type: 'uint8array' })
  if (options?.mangle) body = options.mangle(body)
  return new Response(Buffer.from(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/zip',
      // 実測は `filename="<先頭の 1 段>.zip"`。ヘッダに ASCII 以外を入れられないので符号化した形にする（アプリは読まない）
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(root)}.zip`,
      ...CORS,
    },
  })
}

/** `GET /repository/tree`。`path` の指定は、アプリが使わないので未対応（メディアの一覧もルートだけを読む） */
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
      // GitLab の Commits API の失敗は `commitActions` の中で 400 にする。ここに来るのはモデルの想定外の失敗
      return json(400, { message: e.message })
  }
}
