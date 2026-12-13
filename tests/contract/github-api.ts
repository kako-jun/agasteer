/**
 * 契約テストの下ごしらえ・後始末に使う GitHub REST の薄い呼び出し。
 * アプリの経路（src/lib/api/github.ts）は使わない（テスト対象と準備を分けるため）。
 * ここに書くのは、ブランチの作成・削除と、テストの前提を作る操作（全ファイルの削除）だけ。
 */
import { assertContractBranchName, isStaleContractBranch } from './branch-name'

const API = 'https://api.github.com'

function headers(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
  }
}

async function call(
  token: string,
  method: string,
  path: string,
  body?: unknown
): Promise<Response> {
  return fetch(`${API}${path}`, {
    method,
    headers: headers(token),
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  })
}

export async function getDefaultBranch(token: string, repo: string): Promise<string> {
  const res = await call(token, 'GET', `/repos/${repo}`)
  if (!res.ok) throw new Error(`リポ情報を取得できません（HTTP ${res.status}）`)
  const json = (await res.json()) as { default_branch?: string }
  return json.default_branch || 'main'
}

/** ブランチ先頭のコミット SHA。無ければ（空リポ含む）null */
export async function getBranchHead(
  token: string,
  repo: string,
  branch: string
): Promise<string | null> {
  const res = await call(token, 'GET', `/repos/${repo}/git/ref/heads/${branch}`)
  if (res.status === 404 || res.status === 409) return null
  if (!res.ok) throw new Error(`ブランチ先頭を取得できません（HTTP ${res.status}）`)
  const json = (await res.json()) as { object: { sha: string } }
  return json.object.sha
}

/** 既定ブランチから使い捨てブランチを作る */
export async function createBranchFromDefault(
  token: string,
  repo: string,
  name: string
): Promise<void> {
  const base = await getDefaultBranch(token, repo)
  const sha = await getBranchHead(token, repo, base)
  if (!sha) {
    throw new Error(
      'テスト用リポが空です。READMEなど何か 1 ファイルを置いて既定ブランチを作ってから実行してください'
    )
  }
  const res = await call(token, 'POST', `/repos/${repo}/git/refs`, {
    ref: `refs/heads/${name}`,
    sha,
  })
  if (!res.ok) throw new Error(`ブランチ ${name} を作れません（HTTP ${res.status}）`)
}

/** 使い捨てブランチを消す（既に無くてもよい）。`contract-` で始まらない名前は、通信の前に投げて拒む */
export async function deleteBranch(token: string, repo: string, name: string): Promise<void> {
  assertContractBranchName(name, 'ブランチの削除')
  const res = await call(token, 'DELETE', `/repos/${repo}/git/refs/heads/${name}`)
  if (!res.ok && res.status !== 404 && res.status !== 422) {
    throw new Error(`ブランチ ${name} を消せません（HTTP ${res.status}）`)
  }
}

/** `contract-` で始まるブランチの一覧（名前のみ。100 件ずつ、尽きるまでページを進める） */
export async function listContractBranches(token: string, repo: string): Promise<string[]> {
  const names: string[] = []
  for (let page = 1; page <= 50; page++) {
    const res = await call(
      token,
      'GET',
      `/repos/${repo}/git/matching-refs/heads/contract-?per_page=100&page=${page}`
    )
    if (!res.ok) break
    const refs = (await res.json()) as { ref: string }[]
    names.push(...refs.map((r) => r.ref.replace(/^refs\/heads\//, '')))
    if (refs.length < 100) break
  }
  return names
}

/** 中断で残った古い contract-* ブランチを消す（既定ブランチと、contract- で始まらないものは触らない） */
export async function sweepStaleContractBranches(
  token: string,
  repo: string,
  maxAgeMs = 24 * 60 * 60 * 1000
): Promise<void> {
  const def = await getDefaultBranch(token, repo)
  for (const name of await listContractBranches(token, repo)) {
    if (isStaleContractBranch(name, def, Date.now(), maxAgeMs)) {
      await deleteBranch(token, repo, name)
    }
  }
}

/**
 * 使い捨てブランチの全ファイルを消すコミットを作り、ブランチをそこへ進める（T78 の前提づくり。アプリの経路ではない）。
 * 今の tree の blob を全部 `sha: null`（削除）にした tree を作る。空の tree を作れるかは実機で未確認（#385）。
 * 作ったコミットの SHA を返す。`contract-` で始まらない名前と既定ブランチは、書き込みの前に投げて拒む
 */
export async function deleteAllFiles(token: string, repo: string, branch: string): Promise<string> {
  assertContractBranchName(branch, '全ファイルの削除')
  if (branch === (await getDefaultBranch(token, repo))) {
    throw new Error(`全ファイルの削除: ${branch} は既定ブランチなので触りません`)
  }
  const head = await getBranchHead(token, repo, branch)
  if (!head) throw new Error(`ブランチ ${branch} がありません`)
  const commitRes = await call(token, 'GET', `/repos/${repo}/git/commits/${head}`)
  if (!commitRes.ok) throw new Error(`コミットを読めません（HTTP ${commitRes.status}）`)
  const baseTree = ((await commitRes.json()) as { tree: { sha: string } }).tree.sha
  const treeRes = await call(token, 'GET', `/repos/${repo}/git/trees/${baseTree}?recursive=1`)
  if (!treeRes.ok) throw new Error(`tree を読めません（HTTP ${treeRes.status}）`)
  const tree = (await treeRes.json()) as {
    tree: { path: string; mode: string; type: string }[]
    truncated?: boolean
  }
  if (tree.truncated) throw new Error('tree が大きすぎて一度に読めません')
  const blobs = tree.tree.filter((e) => e.type === 'blob')
  const newTreeRes = await call(token, 'POST', `/repos/${repo}/git/trees`, {
    base_tree: baseTree,
    tree: blobs.map((e) => ({ path: e.path, mode: e.mode, type: 'blob', sha: null })),
  })
  if (!newTreeRes.ok) throw new Error(`空の tree を作れません（HTTP ${newTreeRes.status}）`)
  const newTree = ((await newTreeRes.json()) as { sha: string }).sha
  const newCommitRes = await call(token, 'POST', `/repos/${repo}/git/commits`, {
    message: 'contract: delete all files (T78)',
    tree: newTree,
    parents: [head],
  })
  if (!newCommitRes.ok) throw new Error(`コミットを作れません（HTTP ${newCommitRes.status}）`)
  const sha = ((await newCommitRes.json()) as { sha: string }).sha
  const refRes = await call(token, 'PATCH', `/repos/${repo}/git/refs/heads/${branch}`, {
    sha,
    force: false,
  })
  if (!refRes.ok) throw new Error(`ブランチを進められません（HTTP ${refRes.status}）`)
  return sha
}
