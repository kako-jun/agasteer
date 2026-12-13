/**
 * 契約テストの下ごしらえ・後始末に使う GitLab REST の薄い呼び出し（#385）。
 * アプリの経路（src/lib/api/remote/gitlab-*.ts）は使わない（テスト対象と準備を分けるため）。
 * ここに書くのは、ブランチの作成・保護・削除と、テストの前提を作る操作（全ファイルの削除）だけ。
 *
 * - トークンは `PRIVATE-TOKEN` だけで送り、リダイレクトは追わない（トークンを別ホストへ送らない）
 * - 応答の形は公式ドキュメントと PR 1 のプローブ（gitlab-probe-results.md）に合わせた。保護ブランチ API・
 *   ブランチの検索（`search=^contract-`）・全ファイル削除のコミットは、まだ実機で流していない
 */
import { nextLink, isGitLabApiUrl } from '../../src/lib/api/remote/gitlab-url'
import { assertContractBranchName, isStaleContractBranch } from './branch-name'

const API = 'https://gitlab.com/api/v4'

export interface GitlabTarget {
  token: string
  /** namespace/…/project */
  project: string
}

function projectUrl(t: GitlabTarget): string {
  return `${API}/projects/${encodeURIComponent(t.project)}`
}

async function call(
  t: GitlabTarget,
  method: string,
  path: string,
  body?: unknown
): Promise<Response> {
  const headers: Record<string, string> = { 'PRIVATE-TOKEN': t.token }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  return fetch(`${projectUrl(t)}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
    redirect: 'error',
  })
}

const enc = encodeURIComponent

export interface GitlabProjectInfo {
  defaultBranch: string | null
  isEmpty: boolean
}

export async function getProject(t: GitlabTarget): Promise<GitlabProjectInfo> {
  const res = await call(t, 'GET', '')
  if (!res.ok) throw new Error(`プロジェクト情報を取得できません（HTTP ${res.status}）`)
  const json = (await res.json()) as { default_branch?: string | null; empty_repo?: boolean }
  return { defaultBranch: json.default_branch ?? null, isEmpty: json.empty_repo === true }
}

export async function getDefaultBranch(t: GitlabTarget): Promise<string> {
  return (await getProject(t)).defaultBranch || 'main'
}

/** ブランチ先頭のコミット SHA。ブランチが無ければ（空のプロジェクトを含む）null */
export async function getBranchHead(t: GitlabTarget, branch: string): Promise<string | null> {
  const res = await call(t, 'GET', `/repository/branches/${enc(branch)}`)
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`ブランチ先頭を取得できません（HTTP ${res.status}）`)
  const json = (await res.json()) as { commit?: { id?: string } }
  return json.commit?.id ?? null
}

/** 既定ブランチから使い捨てブランチを作る */
export async function createBranchFromDefault(t: GitlabTarget, name: string): Promise<void> {
  const info = await getProject(t)
  if (info.isEmpty || !info.defaultBranch) {
    throw new Error(
      'テスト用プロジェクトが空です。README など何か 1 ファイルを置いて既定ブランチを作ってから実行してください'
    )
  }
  const res = await call(
    t,
    'POST',
    `/repository/branches?branch=${enc(name)}&ref=${enc(info.defaultBranch)}`
  )
  if (!res.ok) throw new Error(`ブランチ ${name} を作れません（HTTP ${res.status}）`)
}

/**
 * ブランチを保護する（gitlab.com が既定ブランチに自動で付けるのと同じ条件: push・merge は Maintainers、
 * force push は不可。gitlab-probe-results.md の C1・C2）。本番と同じ条件で Push が通ることを確かめるため
 */
export async function protectBranch(t: GitlabTarget, name: string): Promise<void> {
  const res = await call(t, 'POST', '/protected_branches', {
    name,
    push_access_level: 40,
    merge_access_level: 40,
    allow_force_push: false,
  })
  if (!res.ok) throw new Error(`ブランチ ${name} を保護できません（HTTP ${res.status}）`)
}

export interface BranchProtection {
  allowForcePush: boolean
  /** `push_access_levels` の各 `access_level` */
  pushAccessLevels: number[]
  /** `merge_access_levels` の各 `access_level` */
  mergeAccessLevels: number[]
}

/** ブランチの保護の設定（無ければ null）。保護が本番と同じ条件かは `protectionProblem` で見る */
export async function getBranchProtection(
  t: GitlabTarget,
  name: string
): Promise<BranchProtection | null> {
  const res = await call(t, 'GET', `/protected_branches/${enc(name)}`)
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`ブランチ ${name} の保護を読めません（HTTP ${res.status}）`)
  const json = (await res.json()) as {
    allow_force_push?: boolean
    push_access_levels?: { access_level?: unknown }[]
    merge_access_levels?: { access_level?: unknown }[]
  }
  const levels = (xs: { access_level?: unknown }[] | undefined) =>
    (xs ?? []).map((x) => (typeof x.access_level === 'number' ? x.access_level : NaN))
  return {
    allowForcePush: json.allow_force_push === true,
    pushAccessLevels: levels(json.push_access_levels),
    mergeAccessLevels: levels(json.merge_access_levels),
  }
}

/** Maintainers（GitLab の access_level 40） */
const MAINTAINER = 40

/**
 * 保護が本番の既定ブランチと同じ条件（push・merge は Maintainers だけ、force push は不可）でなければ、その理由。
 * 同じなら null。保護が無ければ（null）それも理由になる
 */
export function protectionProblem(p: BranchProtection | null): string | null {
  if (!p) return '保護が効いていません'
  if (p.allowForcePush) return '保護が force push を許しています'
  const onlyMaintainers = (xs: number[]) => xs.length > 0 && xs.every((x) => x === MAINTAINER)
  if (!onlyMaintainers(p.pushAccessLevels)) return 'push が Maintainers（40）だけになっていません'
  if (!onlyMaintainers(p.mergeAccessLevels)) return 'merge が Maintainers（40）だけになっていません'
  return null
}

/** 保護を外す（既に無くてもよい）。`contract-` で始まらない名前は、通信の前に投げて拒む */
export async function unprotectBranch(t: GitlabTarget, name: string): Promise<void> {
  assertContractBranchName(name, 'ブランチの保護の解除')
  const res = await call(t, 'DELETE', `/protected_branches/${enc(name)}`)
  if (!res.ok && res.status !== 404) {
    throw new Error(`ブランチ ${name} の保護を外せません（HTTP ${res.status}）`)
  }
}

/**
 * ブランチを消す（既に無くてもよい）。保護されたブランチは消せないので、先に保護を外す。
 * `contract-` で始まらない名前は、通信の前に投げて拒む
 */
export async function deleteBranch(t: GitlabTarget, name: string): Promise<void> {
  assertContractBranchName(name, 'ブランチの削除')
  const res = await call(t, 'DELETE', `/repository/branches/${enc(name)}`)
  if (!res.ok && res.status !== 404) {
    throw new Error(`ブランチ ${name} を消せません（HTTP ${res.status}）`)
  }
}

/**
 * 保護を外してから消す（後始末。保護を外すのに失敗しても、消すのは試す）。
 * 失敗はどちらも伝える（両方失敗したら、両方の理由を 1 つのエラーにまとめる）
 */
export async function unprotectAndDeleteBranch(t: GitlabTarget, name: string): Promise<void> {
  const errors: unknown[] = []
  try {
    await unprotectBranch(t, name)
  } catch (e) {
    errors.push(e)
  }
  try {
    await deleteBranch(t, name)
  } catch (e) {
    errors.push(e)
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) {
    const text = errors.map((e) => (e instanceof Error ? e.message : String(e))).join(' / ')
    throw new AggregateError(errors, `ブランチ ${name} の後始末に失敗しました: ${text}`)
  }
}

/** `contract-` で始まるブランチの一覧（名前のみ。100 件ずつ、尽きるまでページを進める） */
export async function listContractBranches(t: GitlabTarget): Promise<string[]> {
  const names: string[] = []
  for (let page = 1; page <= 50; page++) {
    const res = await call(
      t,
      'GET',
      `/repository/branches?search=${enc('^contract-')}&per_page=100&page=${page}`
    )
    if (!res.ok) break
    const items = (await res.json()) as { name: string }[]
    names.push(...items.map((b) => b.name))
    if (items.length < 100) break
  }
  return names
}

/** 中断で残った古い contract-* ブランチを、保護を外して消す（既定ブランチと、contract- で始まらないものは触らない） */
export async function sweepStaleContractBranches(
  t: GitlabTarget,
  maxAgeMs = 24 * 60 * 60 * 1000
): Promise<void> {
  const def = await getDefaultBranch(t)
  for (const name of await listContractBranches(t)) {
    if (isStaleContractBranch(name, def, Date.now(), maxAgeMs)) {
      await unprotectAndDeleteBranch(t, name)
    }
  }
}

/** ツリーのファイル（blob）のパスの一覧。keyset のページ分割を `Link` の rel="next" が尽きるまで追う */
async function listFiles(t: GitlabTarget, ref: string): Promise<string[]> {
  const paths: string[] = []
  let url: string | null =
    `${projectUrl(t)}/repository/tree?ref=${enc(ref)}&recursive=true&per_page=100&pagination=keyset`
  for (let page = 0; url && page < 1000; page++) {
    const res: Response = await fetch(url, {
      headers: { 'PRIVATE-TOKEN': t.token },
      cache: 'no-store',
      redirect: 'error',
    })
    if (!res.ok) throw new Error(`ツリーを読めません（HTTP ${res.status}）`)
    const items = (await res.json()) as { path: string; type: string }[]
    paths.push(...items.filter((i) => i.type === 'blob').map((i) => i.path))
    // 次のページはアプリと同じ判定で読む（GitLab の API の外は追わない＝トークンを別ホストへ送らない）
    const next = nextLink(res)
    url = next && isGitLabApiUrl(next) ? next : null
  }
  return paths
}

/**
 * 使い捨てブランチの全ファイルを消すコミットを作る（T78 の前提づくり。アプリの経路ではない）。
 * 作ったコミットの SHA を返す。`contract-` で始まらない名前と既定ブランチは、書き込みの前に投げて拒む
 */
export async function deleteAllFiles(t: GitlabTarget, branch: string): Promise<string> {
  assertContractBranchName(branch, '全ファイルの削除')
  if (branch === (await getDefaultBranch(t))) {
    throw new Error(`全ファイルの削除: ${branch} は既定ブランチなので触りません`)
  }
  const files = await listFiles(t, branch)
  if (files.length === 0) throw new Error('消すファイルがありません')
  const res = await call(t, 'POST', '/repository/commits', {
    branch,
    commit_message: 'contract: delete all files (T78)',
    actions: files.map((file_path) => ({ action: 'delete', file_path })),
  })
  if (!res.ok) throw new Error(`全ファイル削除のコミットを作れません（HTTP ${res.status}）`)
  const json = (await res.json()) as { id?: string }
  if (!json.id) throw new Error('全ファイル削除のコミットの応答に id がありません')
  return json.id
}
