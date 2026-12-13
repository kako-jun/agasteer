/**
 * 偽のリモート: GitHub のメディアリポ（`{owner}/{repo}-media`）の経路（#383 PR 11b）
 *
 * `GitHubWire`（github-wire.ts）は変えずに包み、メディアだけが使う 3 つの経路を足す。ほかの経路
 * （`GET /repos/:repo`・Contents API の GET・PUT・畳み込みの ref・commit）は `GitHubWire` にそのまま渡す。
 * メディアの両形式のパリティ（`media-parity.test.ts`）で、GitLab 形式（`GitLabWire` の `media`）と同じシナリオを
 * 流すためのもの。形は既存のメディアの特性化テスト（`api/__tests__/media*.test.ts`）が置いている応答に合わせた。
 *
 * - `POST /user/repos`（操作名 `createRepo`）: `name` がメディアリポの短縮名のときだけ受け、`auto_init` の
 *   README 付きの最初のコミットを作る。既にあれば 422（並行作成。アプリは成功扱い）
 * - `DELETE /repos/:repo/contents/:path`（操作名 `deleteContents`）: `sha` が先端のファイルと違えば 409、無ければ 404
 * - `GET /repos/:repo/git/trees/HEAD`（操作名 `getTree`）: 既定ブランチの先端のルート直下（非 recursive）。空は 409
 * - `PUT /repos/:repo/contents/:path` で既にあるファイル（`sha` なし）: 422（実 GitHub と同じ。アプリは同名=同内容で
 *   成功扱い）。`GitHubWire` は既存ファイルにも 201 を返す（空リポの初期化にしか使わないため）ので、ここでだけ足す
 *
 * 記録（`calls`）は `GitHubWire` と同じ配列に足す（足した経路の `n` は配列の長さで振るので、通し番号は
 * `GitHubWire` の番号と重なりうる。メディアのテストは番号を見ない）。テスト基盤のみ。
 */
import { RemoteError, type FakeRemote, type RemoteOp } from './fake-remote'
import {
  createGitHubWire,
  normalizeHeaders,
  parseBody,
  sortKeys,
  type GitHubWire,
  type WireCall,
} from './github-wire'

export interface GitHubMediaWireOptions {
  /** メディアリポの中身。作成前は `setRepoExists(false)` にしておく */
  remote: FakeRemote
  /** `owner/repo-media` */
  repo: string
}

const API = 'https://api.github.com'

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

export function createGitHubMediaWire(options: GitHubMediaWireOptions): GitHubWire {
  const { remote, repo } = options
  const base = createGitHubWire({ remote, repo })
  return {
    calls: base.calls,
    resetCalls: base.resetCalls,
    async fetch(input, init) {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      const op = mediaOp(method, url, repo)
      if (!op) return base.fetch(input, init)
      // 新規ファイルの PUT は GitHubWire のまま（既にあるときだけ 422 をここで返す）
      if (op.op === 'putContents' && !(remote.exists() && remote.files().has(op.path!))) {
        return base.fetch(input, init)
      }
      const headers = normalizeHeaders(init?.headers)
      const rawBody = typeof init?.body === 'string' ? init.body : undefined
      const call: WireCall = {
        n: base.calls.length + 1,
        device: 'unknown',
        method,
        url,
        headers: sortKeys(headers),
        cache: (init as { cache?: string } | undefined)?.cache,
        body: parseBody(rawBody),
        status: null,
      }
      base.calls.push(call)
      const { fault, gate } = remote.intercept(op.op)
      if (gate) await gate
      if (fault?.kind === 'fail') {
        call.status = fault.status
        return json(fault.status, { message: fault.message ?? 'Injected failure' })
      }
      const res = execute(remote, repo, op, headers.authorization, rawBody)
      call.status = res.status
      return res
    },
  }
}

function mediaOp(
  method: string,
  url: string,
  repo: string
): { op: RemoteOp; path?: string } | null {
  if (!url.startsWith(API)) return null
  const path = new URL(url).pathname
  if (path === '/user/repos' && method === 'POST') return { op: 'createRepo' }
  const prefix = `/repos/${repo}`
  if (path === `${prefix}/git/trees/HEAD` && method === 'GET') return { op: 'getTree' }
  const m = new RegExp(`^${prefix}/contents/(.+)$`).exec(path)
  if (m && method === 'DELETE') return { op: 'deleteContents', path: decodeURIComponent(m[1]) }
  if (m && method === 'PUT') return { op: 'putContents', path: decodeURIComponent(m[1]) }
  return null
}

function execute(
  remote: FakeRemote,
  repo: string,
  route: { op: RemoteOp; path?: string },
  authorization: string | undefined,
  rawBody: string | undefined
): Response {
  try {
    remote.checkToken(authorization?.replace(/^Bearer /i, ''))
    const body = (rawBody ? JSON.parse(rawBody) : {}) as Record<string, unknown>
    const shortName = repo.slice(repo.indexOf('/') + 1)
    if (route.op === 'createRepo') {
      if (body.name !== shortName || body.private !== true || body.auto_init !== true) {
        return json(400, { message: 'unexpected repository' })
      }
      if (remote.exists()) return json(422, { message: 'name already exists on this account' })
      remote.setRepoExists(true)
      remote.initialCommit(
        remote.defaultBranch,
        [{ path: 'README.md', content: new TextEncoder().encode(`# ${shortName}\n`) }],
        'Initial commit'
      )
      return json(201, { name: shortName, full_name: repo, default_branch: remote.defaultBranch })
    }
    remote.checkRepo()
    if (route.op === 'putContents') return json(422, { message: '"sha" wasn\'t supplied.' })
    const head = remote.headOf()
    if (route.op === 'getTree') {
      if (!head) return json(409, { message: 'Git Repository is empty.' })
      const { entries } = remote.listTree(remote.resolveTreeish(head))
      return json(200, { tree: entries.filter((e) => !e.path.includes('/')), truncated: false })
    }
    // deleteContents
    const files = new Map(head ? remote.files(head) : [])
    const hit = files.get(route.path!)
    if (!hit) return json(404, { message: 'Not Found' })
    if (body.sha !== hit.sha) return json(409, { message: 'does not match' })
    files.delete(route.path!)
    const commit = remote.commitOnBranch(remote.defaultBranch, files, String(body.message ?? ''))
    return json(200, {
      content: null,
      commit: { sha: commit.sha, tree: { sha: commit.tree }, message: commit.message },
    })
  } catch (e) {
    if (e instanceof RemoteError) {
      return json(e.code === 'unauthorized' ? 401 : 404, { message: e.message })
    }
    throw e
  }
}
