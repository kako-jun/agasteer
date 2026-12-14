/**
 * GitLab のプロジェクト情報（`default_branch`）の入口をまたぐ短期キャッシュ（#423）。
 *
 * 同期の入口（Pull・Push・stale 判定・競合のマージ反映前・診断）ごとに窓口（`GitLabRemote`）が作り直され、
 * 窓口の `project` では入口をまたげない。1 回の競合で `GET /projects/:id` を約 6 回呼ぶので、モジュール単位で
 * 短い間だけ使い回す。依存を持たない独立のモジュールにしてあるのは、テストの共通セットアップ
 * （`src/test/reset-gitlab-cache.ts`）が、各テストの `vi.mock` より先に本物の窓口を読み込まずに空にできるようにするため。
 *
 * - キーはプロジェクトのパス＋トークンのハッシュ（トークンの生値はキーにも出さない）。値は `defaultBranch` だけ
 * - `empty_repo: true` は覚えない（直後の最初のコミットで変わる）。空でないと確かめられたときだけ入れる
 * - ブランチの読み取りが 404（デフォルトブランチ名の変更・空に見えた）なら破棄して読み直す（`gitlab-remote.ts`）
 */

/** 有効期限（ミリ秒） */
export const PROJECT_CACHE_TTL_MS = 60_000

const cache = new Map<string, { defaultBranch: string | null; expiresAt: number }>()

/**
 * キャッシュキー用の非暗号ハッシュ（FNV-1a 系を 2 種。メモリ内の識別だけに使う。生のトークンを残さないため）。
 * 弱いので別のトークンが衝突しうるが、その影響は「同じプロジェクトのパスの `default_branch` を 60 秒共有する」だけ
 * （値はブランチ名のみ。認証の結果は共有しない）。8 桁ずつ 0 埋めして連結の曖昧さをなくす
 */
function tokenFingerprint(token: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let i = 0; i < token.length; i++) {
    const c = token.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193) >>> 0
    b = Math.imul(b + c, 0x811c9dc5) >>> 0
  }
  return `${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`
}

export function projectCacheKey(projectPath: string, token: string): string {
  return `${projectPath}\n${tokenFingerprint(token)}`
}

/** 期限内の `default_branch`（無ければ undefined。期限切れは捨てる） */
export function getCachedDefaultBranch(key: string, now: number): string | null | undefined {
  const hit = cache.get(key)
  if (!hit) return undefined
  if (now >= hit.expiresAt) {
    cache.delete(key)
    return undefined
  }
  return hit.defaultBranch
}

export function setCachedDefaultBranch(
  key: string,
  defaultBranch: string | null,
  now: number
): void {
  cache.set(key, { defaultBranch, expiresAt: now + PROJECT_CACHE_TTL_MS })
}

export function deleteCachedProject(key: string): void {
  cache.delete(key)
}

/** テスト用: キャッシュを空にする */
export function clearGitLabProjectCache(): void {
  cache.clear()
}
