/**
 * GitLab のまとめ取り（`archive.zip`）の純粋層（#382・#360 PR 10）
 *
 * zip のバイト列を展開し、リポジトリ内のパスに直し、tree の blob SHA と一致したものだけを返す。
 * fetch・設定・待ちには触れない（取得と 429 の扱いは `gitlab-bulk.ts`）。
 *
 * zip の中の名前は `<先頭の 1 段>/<リポジトリ内のフルパス>`（実測 C6）。先頭の 1 段は
 * `<project>-<sha>-<sha>-<path を - でつないだもの>` のような複合名で、プロジェクト名や GitLab の
 * 版で変わりうるので、名前は決め打ちせず「全エントリに共通の先頭 1 段」を外す。
 * 共通の 1 段が無い zip は形が想定外なので、何も使わない（呼び出し側は 1 件ずつに落とす）。
 */

import JSZip from 'jszip'
import { calculateGitBlobShaFromBytes } from '../github/sha'

/**
 * zip のエントリ名から、全エントリに共通の先頭 1 段を外した名前を返す（ディレクトリのエントリは含めない）。
 * 共通の先頭 1 段が無い（段が 1 つしか無い名前がある・先頭の段が違う名前がある）ときは null
 */
export function stripArchiveRoot(names: string[]): Map<string, string> | null {
  let root: string | null = null
  const out = new Map<string, string>()
  for (const name of names) {
    const slash = name.indexOf('/')
    if (slash <= 0) return null
    const head = name.slice(0, slash)
    if (root === null) root = head
    else if (head !== root) return null
    // ディレクトリのエントリ（末尾が `/`）は使わない
    if (name.endsWith('/')) continue
    const rest = name.slice(slash + 1)
    if (rest) out.set(name, rest)
  }
  return root === null ? null : out
}

/**
 * zip を展開し、リポジトリ内のパス → バイト列にする。`scopePath`（`.agasteer/notes` など）の下で、
 * かつ `wantedPaths`（これから取る本文の tree の path）に入っているエントリだけを伸長して返す。
 * 形の確かめ（全エントリに共通の先頭 1 段）は、欲しいかどうかに関係なく全エントリの名前で行う。
 * zip として読めない・形が想定外・欲しいエントリの伸長に失敗したときは null（例外は投げない）
 */
export async function extractArchive(
  zipBytes: Uint8Array,
  scopePath: string,
  wantedPaths: ReadonlySet<string>
): Promise<Map<string, Uint8Array> | null> {
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(zipBytes)
  } catch {
    return null
  }
  const names = Object.keys(zip.files)
  const stripped = stripArchiveRoot(names)
  if (!stripped) return null
  const prefix = `${scopePath}/`
  const out = new Map<string, Uint8Array>()
  try {
    for (const [name, path] of stripped) {
      if (!path.startsWith(prefix) || !wantedPaths.has(path)) continue
      const entry = zip.files[name]
      if (!entry || entry.dir) continue
      out.set(path, await entry.async('uint8array'))
    }
  } catch {
    // 欲しいエントリに中身が壊れたもの（伸長の失敗）がある zip は、まとめて使わない
    return null
  }
  return out
}

/**
 * 展開したファイルのうち、tree の path と blob SHA が一致するものだけを、blob SHA → バイト列で返す。
 * 一致しないもの（`.gitattributes` の export での加工など）と zip に無いものは含めない（1 件ずつ取り直す）
 */
export async function matchArchiveBlobs(
  extracted: Map<string, Uint8Array>,
  wanted: { path: string; sha: string }[]
): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>()
  for (const file of wanted) {
    if (out.has(file.sha)) continue
    const bytes = extracted.get(file.path)
    if (!bytes) continue
    if ((await calculateGitBlobShaFromBytes(bytes)) === file.sha) out.set(file.sha, bytes)
  }
  return out
}
