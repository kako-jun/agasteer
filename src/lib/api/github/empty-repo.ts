/**
 * 「tree が取得できないが、リポジトリは正当に空」の判定（副作用層・#326）
 */

/** ファイルが 1 つも無い tree の SHA（git で固定）。全ファイルを削除した HEAD が指す */
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

export type EmptyRepoCheck = { empty: false } | { empty: true; headSha?: string }

/**
 * ブランチ名での tree 取得が 404 / 409 のとき、空として扱ってよいかを ref の結果で確かめる。
 * - ref も 404 / 409: コミットやブランチが無い
 * - ref が指すコミットの tree が空 tree: 全ファイルを削除したリポジトリ
 * それ以外（確認できない場合を含む）は空とみなさない。内容のあるリポジトリを
 * 空として取り込むと、次の Push でリモートの内容が消えるため。
 */
export async function checkEmptyRepo(
  repoName: string,
  headers: Record<string, string>,
  refStatus: number,
  headSha: string | undefined
): Promise<EmptyRepoCheck> {
  if (refStatus === 404 || refStatus === 409) return { empty: true }
  if (!headSha) return { empty: false }
  const res = await fetch(`https://api.github.com/repos/${repoName}/git/commits/${headSha}`, {
    headers,
  })
  if (!res.ok) return { empty: false }
  const commit = await res.json()
  return commit.tree?.sha === EMPTY_TREE_SHA ? { empty: true, headSha } : { empty: false }
}
