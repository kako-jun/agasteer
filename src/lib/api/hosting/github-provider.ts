/**
 * GitHub REST API 向けの HostingProvider 実装（#360 第1段階）
 *
 * 従来、各所に散らばっていた `https://api.github.com/...` の URL 組み立てと
 * `Authorization: Bearer` ヘッダをそのまま移したもの。URL・ヘッダ・メソッドは不変。
 */
import type { GetContentsOptions, HostingProvider, HostingRequest, RequestExtras } from './types'

const API_BASE = 'https://api.github.com'
const JSON_HEADERS = { 'Content-Type': 'application/json' }

export class GitHubProvider implements HostingProvider {
  readonly id = 'github' as const

  constructor(private readonly token: string) {}

  authHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.token}` }
  }

  /** ボディなし（GET）のリクエスト */
  private get(url: string, extras: RequestExtras = {}, accept?: string): HostingRequest {
    const headers: Record<string, string> = {
      ...this.authHeaders(),
      ...(extras.contentType ? JSON_HEADERS : {}),
      ...(accept ? { Accept: accept } : {}),
    }
    return { url, init: { headers, ...this.extraInit(extras) } }
  }

  /** ボディあり（POST/PUT/PATCH/DELETE）のリクエスト */
  private send(
    method: string,
    url: string,
    body: string,
    extras: RequestExtras = {}
  ): HostingRequest {
    return {
      url,
      init: {
        method,
        headers: { ...this.authHeaders(), ...JSON_HEADERS },
        body,
        ...this.extraInit(extras),
      },
    }
  }

  private extraInit(extras: RequestExtras): RequestInit {
    return {
      ...(extras.cache ? { cache: extras.cache } : {}),
      ...(extras.signal ? { signal: extras.signal } : {}),
    }
  }

  private contentsUrl(repo: string, path: string, encodePath?: boolean): string {
    return `${API_BASE}/repos/${repo}/contents/${encodePath ? encodeURIComponent(path) : path}`
  }

  getUser(extras?: RequestExtras): HostingRequest {
    return this.get(`${API_BASE}/user`, extras)
  }

  getRepo(repo: string, extras?: RequestExtras): HostingRequest {
    return this.get(`${API_BASE}/repos/${repo}`, extras)
  }

  createUserRepo(body: string, extras?: RequestExtras): HostingRequest {
    return this.send('POST', `${API_BASE}/user/repos`, body, extras)
  }

  getRef(repo: string, branch: string, extras?: RequestExtras): HostingRequest {
    return this.get(`${API_BASE}/repos/${repo}/git/ref/heads/${branch}`, extras)
  }

  updateRef(repo: string, branch: string, body: string, extras?: RequestExtras): HostingRequest {
    return this.send('PATCH', `${API_BASE}/repos/${repo}/git/refs/heads/${branch}`, body, extras)
  }

  getCommit(repo: string, sha: string, extras?: RequestExtras): HostingRequest {
    return this.get(`${API_BASE}/repos/${repo}/git/commits/${sha}`, extras)
  }

  createCommit(repo: string, body: string, extras?: RequestExtras): HostingRequest {
    return this.send('POST', `${API_BASE}/repos/${repo}/git/commits`, body, extras)
  }

  getTree(
    repo: string,
    treeish: string,
    options: { recursive?: boolean } = {},
    extras?: RequestExtras
  ): HostingRequest {
    const query = options.recursive ? '?recursive=1' : ''
    return this.get(`${API_BASE}/repos/${repo}/git/trees/${treeish}${query}`, extras)
  }

  createTree(repo: string, body: string, extras?: RequestExtras): HostingRequest {
    return this.send('POST', `${API_BASE}/repos/${repo}/git/trees`, body, extras)
  }

  getBlob(repo: string, sha: string, extras?: RequestExtras): HostingRequest {
    return this.get(`${API_BASE}/repos/${repo}/git/blobs/${sha}`, extras)
  }

  getContents(repo: string, path: string, options: GetContentsOptions = {}): HostingRequest {
    const base = this.contentsUrl(repo, path, options.encodePath)
    // ref にコミット SHA を渡すと、そのコミットの本文を読む（ブランチ先頭が進んでも混ざらない）
    const params: string[] = []
    if (options.cacheBust) params.push(`t=${Date.now()}`)
    if (options.ref) params.push(`ref=${encodeURIComponent(options.ref)}`)
    const url = params.length > 0 ? `${base}?${params.join('&')}` : base
    // raw はBase64デコードを省きレスポンスサイズを抑える
    const accept = options.accept ?? (options.raw ? 'application/vnd.github.raw' : undefined)
    return this.get(url, options, accept)
  }

  putContents(
    repo: string,
    path: string,
    body: string,
    options: Pick<GetContentsOptions, 'encodePath'> & RequestExtras = {}
  ): HostingRequest {
    return this.send('PUT', this.contentsUrl(repo, path, options.encodePath), body, options)
  }

  deleteContents(
    repo: string,
    path: string,
    body: string,
    options: Pick<GetContentsOptions, 'encodePath'> & RequestExtras = {}
  ): HostingRequest {
    return this.send('DELETE', this.contentsUrl(repo, path, options.encodePath), body, options)
  }
}
