/**
 * 契約テストの下ごしらえ・後始末に使う GitHub REST の薄い呼び出し。
 * アプリの経路（src/lib/api/github.ts）は使わない（テスト対象と準備を分けるため）。
 */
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

/** 使い捨てブランチを消す（既に無くてもよい） */
export async function deleteBranch(token: string, repo: string, name: string): Promise<void> {
  const res = await call(token, 'DELETE', `/repos/${repo}/git/refs/heads/${name}`)
  if (!res.ok && res.status !== 404 && res.status !== 422) {
    throw new Error(`ブランチ ${name} を消せません（HTTP ${res.status}）`)
  }
}

/** contract-<日時>-<乱数> */
export function makeBranchName(now: Date = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  const rand = Math.random().toString(36).slice(2, 8)
  return `contract-${stamp}-${rand}`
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

/** ブランチ名 contract-<yyyymmddThhmmssZ>-<乱数> から作成時刻を読む。読めなければ null */
export function branchCreatedAt(name: string): number | null {
  const m = /^contract-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-/.exec(name)
  if (!m) return null
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
}

/** 中断で残った古い contract-* ブランチを消す（既定ブランチと、contract- で始まらないものは触らない） */
export async function sweepStaleContractBranches(
  token: string,
  repo: string,
  maxAgeMs = 24 * 60 * 60 * 1000
): Promise<void> {
  const def = await getDefaultBranch(token, repo)
  for (const name of await listContractBranches(token, repo)) {
    if (name === def || !name.startsWith('contract-')) continue
    const at = branchCreatedAt(name)
    if (at !== null && Date.now() - at > maxAgeMs) await deleteBranch(token, repo, name)
  }
}

/**
 * 旧方式の `POST /git/trees`（`base_tree` なし・全エントリ）。tree オブジェクトを作るだけで、
 * どのブランチ・コミットも動かさない。返る tree SHA を比べるための参照値（#426）。
 * `doFetch` は、呼び出し元が差し替えた fetch の「元の関数」を渡す（差し替えで数えないため）。
 */
export async function postFullTree(
  doFetch: typeof fetch,
  token: string,
  repo: string,
  entries: unknown[]
): Promise<string> {
  const res = await doFetch(`${API}/repos/${repo}/git/trees`, {
    method: 'POST',
    headers: headers(token),
    body: JSON.stringify({ tree: entries }),
    cache: 'no-store',
  })
  if (!res.ok) throw new Error(`旧方式の POST /git/trees が失敗しました（HTTP ${res.status}）`)
  return ((await res.json()) as { sha: string }).sha
}
