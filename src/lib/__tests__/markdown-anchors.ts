/**
 * テスト用: Markdown の見出しから GitHub と同じ規則でアンカーを作る（#384 PR 12b）。
 *
 * GitHub（github-slugger）の規則: 見出しの表示テキストを小文字にし、文字・数字・結合文字・`_`・`-`・空白以外を除き、
 * 空白を `-` にする。同じアンカーが 2 回目以降に出たら `-1`、`-2` … を付ける。
 * 表示テキストは、インラインコードの `` ` ``・リンクの `[文](先)` の記号・強調の `*` を外したもの。
 */
import { readFileSync } from 'node:fs'

/** 見出し 1 つのアンカー（重複の番号は付けない） */
export function githubSlug(heading: string): string {
  const text = heading
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*+/g, '')
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-')
}

/** コードブロック（``` で囲んだ部分）を空行にした本文の行 */
export function linesOutsideCode(markdown: string): string[] {
  let inFence = false
  return markdown.split('\n').map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      return ''
    }
    return inFence ? '' : line
  })
}

/** 見出しの行（`#` の数とテキスト）。コードブロックの中は除く */
export function headingsOf(markdown: string): { level: number; text: string }[] {
  return linesOutsideCode(markdown)
    .map((line) => line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ level: m[1].length, text: m[2] }))
}

/** ファイルの全見出しのアンカー（重複の番号つき） */
export function anchorsOf(markdown: string): Set<string> {
  const seen = new Map<string, number>()
  const out = new Set<string>()
  for (const { text } of headingsOf(markdown)) {
    const base = githubSlug(text)
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    out.add(n === 0 ? base : `${base}-${n}`)
  }
  return out
}

export function readText(path: string): string {
  return readFileSync(path, 'utf8')
}
