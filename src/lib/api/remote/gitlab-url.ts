/**
 * GitLab の REST の URL の部品（#360・#383 PR 11b）。import を持たない純粋な関数だけを置く
 * （メディアの窓口 `media-remote.ts` が、同期の本体の型（`types.ts`）を推移的に読み込まずに使うため）
 *
 * - keyset のページ分割の次ページ（`Link` の rel="next"）は、GitLab の API の外を指すものを追わない
 *   （`PRIVATE-TOKEN` を付けて送るので、トークンを別ホストへ送らない）
 */

export const GITLAB_API = 'https://gitlab.com/api/v4'

/**
 * GitLab へのリクエストはリダイレクトを追わない（#383 PR 11b）。fetch はオリジンをまたぐリダイレクトで
 * `Authorization` は外すが、`PRIVATE-TOKEN` のような独自ヘッダはそのまま送るので、追うとトークンが別ホストへ渡りうる。
 * GitLab の REST はリダイレクトを返さない前提なので、来たら失敗（fetch が TypeError で reject）にする
 */
export const GITLAB_REDIRECT: RequestRedirect = 'error'

/** プロジェクトの API の URL（`namespace/…/project` 全体を 1 段にエンコードする。§1.9） */
export function gitlabProjectUrl(projectPath: string): string {
  return `${GITLAB_API}/projects/${encodeURIComponent(projectPath)}`
}

/** `Link: <url>; rel="next"` の次ページ URL。無ければ null（最後のページには `Link` が無い。C15） */
export function nextLink(res: Response): string | null {
  const link = res.headers.get('Link')
  if (!link) return null
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part)
    if (m) return m[1]
  }
  return null
}

/**
 * `https://gitlab.com/api/v4/` 配下の絶対 URL か。トークンを付けて送ってよいかの判定なので、書き方も厳格に見る:
 * 相対・他ホスト・http・ポートの明示（`:443` も）・大文字のホスト・userinfo（`https://u:p@gitlab.com/…`）・
 * `..` で API の外へ抜けるものは false
 */
export function isGitLabApiUrl(raw: string): boolean {
  if (!raw.startsWith(`${GITLAB_API}/`)) return false
  try {
    const u = new URL(raw)
    return (
      u.protocol === 'https:' &&
      u.username === '' &&
      u.password === '' &&
      u.origin === new URL(GITLAB_API).origin &&
      u.pathname.startsWith(new URL(GITLAB_API).pathname + '/')
    )
  } catch {
    return false
  }
}
