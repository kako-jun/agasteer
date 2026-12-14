/**
 * 契約テストの書き込みの見張り（#385）。
 *
 * 契約テストの実行中は fetch を包み、書き込み（GET・HEAD 以外）を 1 件ずつ宛先とブランチで確かめる。
 * 許す範囲の外へ向いたものは、**送る前に投げて止め**、記録する（アプリが例外を握りつぶして「失敗」に
 * 読み替えても、記録をテストの後で確かめて失敗にする。`harness.ts`）。
 *
 * 読み取りの経路が上書きに従うことは、`harness.ts` の書き込み前の確かめで見る。書き込みの経路には、上書きを
 * 通らないものがある（例: GitHub の空のブランチの初回コミット `initEmptyRepo` は Contents API の PUT を
 * `branch` なしで送り、上書きが存在しないブランチを指すと既定ブランチへ書く）。アプリのコードは変えず、
 * ここで宛先の側から止める。
 *
 * 許す範囲（これ以外の書き込みはすべて止める。別の同期先・別のリポ・知らない API も止める）:
 * - ノートのリポ（プロジェクト）:
 *   - 契約用ブランチへの書き込み（GitHub: Contents API の PUT・DELETE で `branch` が契約用ブランチ、
 *     `git/refs/heads/<契約用ブランチ>` の PATCH。GitLab: Commits API で `branch` が契約用ブランチ）
 *   - ref を動かさないオブジェクトの作成（GitHub の `git/blobs`・`git/trees`・`git/commits` の POST）
 *   - 準備: 契約用ブランチの作成（GitHub の `git/refs` の POST、GitLab の `repository/branches` の POST）と、
 *     GitLab の保護（`protected_branches` の POST）。どちらも名前が契約用ブランチと一致するものだけ
 *   - 後始末: `contract-` で始まるブランチの削除と、GitLab の保護の解除（中断で残った古い契約用ブランチの
 *     掃除も通すため、今回の契約用ブランチに限らない。既定ブランチを除くことは補助関数の側でも確かめる）
 * - メディアのリポ（`<ノートのリポ>-media` と完全に一致するもの）: アプリのメディアの書き込み
 *   （GitHub: リポの作成・Contents API の PUT・DELETE・オブジェクトの作成・履歴の畳み込みの ref の PATCH、
 *   GitLab: プロジェクトの作成・Commits API）。メディアは同期先ブランチの上書きが効かず（`sync-branch.ts`）、
 *   アプリは常にメディアのリポの既定ブランチへ書くので、ブランチは見ない。代わりに、リポが契約用の
 *   `-media` と完全に一致することだけを許し、テスト用の `-media` は中身が消えてよい使い捨てであることを
 *   手順書で求める（`media.contract.ts` も書き込みの前に同じ一致を確かめる）
 *
 * 記録・例外の文には、メソッドとクエリを除いた URL だけを出す（トークンはヘッダにだけあり、出さない）。
 */
import { isContractBranchName } from './branch-name'
import type { ContractHostName } from './env'

const GITHUB_ORIGIN = 'https://api.github.com'
const GITLAB_ORIGIN = 'https://gitlab.com'
const GITLAB_API_PATH = '/api/v4'

export interface WriteGuardScope {
  host: ContractHostName
  /** ノートのリポ（GitHub は owner/repo、GitLab は namespace/project） */
  target: string
  /** 今回の契約用ブランチ。null ならノートのリポへの書き込みをすべて止める（メディアだけのテスト） */
  branch: string | null
}

export interface WriteRequest {
  method: string
  url: string
  /** JSON の本文を読んだもの（読めなければ undefined） */
  body: Record<string, unknown> | undefined
}

/** 見張りが止めた書き込み（アプリが握りつぶしても、記録から失敗にする） */
export class ContractWriteBlocked extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContractWriteBlocked'
  }
}

/** 書き込みを許すなら null、止めるなら理由 */
export function checkWrite(scope: WriteGuardScope, req: WriteRequest): string | null {
  const method = req.method.toUpperCase()
  if (method === 'GET' || method === 'HEAD') return null
  let u: URL
  try {
    u = new URL(req.url)
  } catch {
    return '読めない URL への書き込み'
  }
  if (scope.host === 'github' && u.origin === GITHUB_ORIGIN) {
    return checkGithub(scope, method, u, req.body)
  }
  if (scope.host === 'gitlab' && u.origin === GITLAB_ORIGIN) {
    return checkGitlab(scope, method, u, req.body)
  }
  return `契約テストの同期先（${scope.host}）以外への書き込み`
}

function shortName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

function branchLabel(v: unknown): string {
  return v === undefined ? '(指定なし＝既定ブランチ)' : String(v)
}

function noNotesWrite(scope: WriteGuardScope): string | null {
  return scope.branch === null ? 'このテストはノートのリポへ書きません' : null
}

function checkGithub(
  scope: WriteGuardScope,
  method: string,
  u: URL,
  body: WriteRequest['body']
): string | null {
  const media = `${scope.target}-media`
  if (u.pathname === '/user/repos' && method === 'POST') {
    return body?.name === shortName(media) ? null : 'メディアのリポ以外の作成'
  }
  const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(u.pathname)
  if (!m) return '知らない API への書き込み'
  const [, repo, rest = ''] = m
  if (repo === media) {
    const ok =
      ((method === 'PUT' || method === 'DELETE') && rest.startsWith('/contents/')) ||
      (method === 'POST' && /^\/git\/(blobs|trees|commits)$/.test(rest)) ||
      (method === 'PATCH' && rest.startsWith('/git/refs/heads/'))
    return ok ? null : 'メディアのリポへの、知らない書き込み'
  }
  if (repo !== scope.target) return `契約テストの対象外のリポ ${repo} への書き込み`
  const none = noNotesWrite(scope)
  if (none) return none
  if ((method === 'PUT' || method === 'DELETE') && rest.startsWith('/contents/')) {
    return body?.branch === scope.branch
      ? null
      : `Contents API の ${method} が契約用ブランチ以外へ向いています（branch=${branchLabel(body?.branch)}）`
  }
  if (method === 'POST' && /^\/git\/(blobs|trees|commits)$/.test(rest)) return null
  if (method === 'POST' && rest === '/git/refs') {
    return body?.ref === `refs/heads/${scope.branch}` ? null : '契約用ブランチ以外の ref の作成'
  }
  const ref = /^\/git\/refs\/heads\/(.+)$/.exec(rest)
  if (ref) {
    const name = decodeURIComponent(ref[1])
    if (method === 'PATCH') {
      return name === scope.branch ? null : `契約用ブランチ以外の ref（${name}）の更新`
    }
    if (method === 'DELETE') {
      return isContractBranchName(name) ? null : `contract- で始まらない ref（${name}）の削除`
    }
  }
  return '知らない書き込み'
}

function checkGitlab(
  scope: WriteGuardScope,
  method: string,
  u: URL,
  body: WriteRequest['body']
): string | null {
  const media = `${scope.target}-media`
  if (u.pathname === `${GITLAB_API_PATH}/projects` && method === 'POST') {
    return body?.path === shortName(media) ? null : 'メディアのプロジェクト以外の作成'
  }
  const m = new RegExp(`^${GITLAB_API_PATH}/projects/([^/]+)(/.*)?$`).exec(u.pathname)
  if (!m) return '知らない API への書き込み'
  const project = decodeURIComponent(m[1])
  const rest = m[2] ?? ''
  if (project === media) {
    return method === 'POST' && rest === '/repository/commits'
      ? null
      : 'メディアのプロジェクトへの、知らない書き込み'
  }
  if (project !== scope.target) return `契約テストの対象外のプロジェクト ${project} への書き込み`
  const none = noNotesWrite(scope)
  if (none) return none
  if (method === 'POST' && rest === '/repository/commits') {
    return body?.branch === scope.branch
      ? null
      : `Commits API が契約用ブランチ以外へ向いています（branch=${branchLabel(body?.branch)}）`
  }
  if (method === 'POST' && rest === '/repository/branches') {
    return u.searchParams.get('branch') === scope.branch ? null : '契約用ブランチ以外の作成'
  }
  if (method === 'POST' && rest === '/protected_branches') {
    return body?.name === scope.branch ? null : '契約用ブランチ以外の保護'
  }
  const del = /^\/(repository\/branches|protected_branches)\/([^/]+)$/.exec(rest)
  if (method === 'DELETE' && del) {
    const name = decodeURIComponent(del[2])
    return isContractBranchName(name)
      ? null
      : `contract- で始まらないブランチ（${name}）の削除・保護の解除`
  }
  return '知らない書き込み'
}

function parseBody(body: unknown): WriteRequest['body'] {
  if (typeof body !== 'string') return undefined
  try {
    const v: unknown = JSON.parse(body)
    return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function toWriteRequest(input: RequestInfo | URL, init?: RequestInit): WriteRequest {
  const isRequest = typeof Request !== 'undefined' && input instanceof Request
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const method = init?.method ?? (isRequest ? (input as Request).method : 'GET')
  // Request の本文は同期では読めない。読めない本文の書き込みは、ブランチを確かめられないので止まる
  return { method, url, body: parseBody(init?.body) }
}

export interface InstalledWriteGuard {
  /** 止めた書き込み（メソッドとクエリを除いた URL と理由） */
  readonly violations: string[]
  /** fetch を元に戻す */
  uninstall(): void
}

/** fetch を包んで見張りを付ける。uninstall で元に戻す */
export function installWriteGuard(scope: WriteGuardScope): InstalledWriteGuard {
  const original = globalThis.fetch
  const violations: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = toWriteRequest(input, init)
    const reason = checkWrite(scope, req)
    if (reason !== null) {
      const message = `契約テストの見張りが書き込みを止めました: ${req.method.toUpperCase()} ${req.url.split('?')[0]} — ${reason}`
      violations.push(message)
      throw new ContractWriteBlocked(message)
    }
    if (process.env.AGASTEER_CONTRACT_TRACE !== '1') return original(input, init)
    // 通信ログ（#385。GitLab の短時間上限に何件使っているかを数える用。クエリとヘッダは出さない）
    const res = await original(input, init)
    console.error(
      `[trace] ${Date.now()} ${req.method.toUpperCase()} ${req.url.split('?')[0]} ${res.status}`
    )
    if (res.status === 422) {
      // 422 の理由（公開 API のエラー文言。トークンは含まない）。同時 Push の負け方の見分けに使う
      console.error(`[trace-422] ${(await res.clone().text()).slice(0, 300)}`)
    }
    return res
  }) as typeof fetch
  return {
    violations,
    uninstall: () => {
      globalThis.fetch = original
    },
  }
}
