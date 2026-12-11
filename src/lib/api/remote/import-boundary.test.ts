/**
 * import 制限の静的検査（#360 PR 5・#377。設計書 gitlab-design.md §1.1・§2.2）
 *
 * 同期先に依存する低水準の部品（リクエストの組み立て＝`api/hosting/`、tree 作成の再送＝`api/github/create-tree`）を
 * import してよいのは、`api/remote/`（GitHub 版 `SyncRemote`）と、PR 11 まで移し替えないメディアの 3 ファイルだけ。
 * 上の層（actions・stores・sync・diagnostics・api の同期）は `api/remote/` を通す。
 * このリポには ESLint が無い（依存を足さない）ので、ソースを読んで検査する。
 */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, dirname, sep } from 'node:path'

const SRC = resolve(__dirname, '../../..')

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) {
      if (name === 'node_modules') continue
      walk(full, out)
    } else if (/\.(ts|svelte)$/.test(name) && !/\.test\.ts$/.test(name)) {
      out.push(full)
    }
  }
  return out
}

/** `src/` からの相対パス（区切りは /）で、import の指す先を返す。相対 import だけを対象にする */
function importTargets(file: string): string[] {
  const text = readFileSync(file, 'utf8')
  const targets: string[] = []
  const re = /(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const abs = resolve(dirname(file), m[1])
    targets.push(relative(SRC, abs).split(sep).join('/'))
  }
  return targets
}

const toRel = (file: string) => relative(SRC, file).split(sep).join('/')

/** 低水準の部品（GitHub のリクエスト・再送）。`lib/api/hosting`・`lib/api/github/create-tree` */
const RESTRICTED = [/^lib\/api\/hosting(\/|$)/, /^lib\/api\/github\/create-tree$/]

/** 低水準の部品を import してよいファイル */
const ALLOWED_IMPORTERS = [
  /^lib\/api\/remote\//,
  /^lib\/api\/hosting\//,
  // PR 11（メディアの移し替え）まで残る
  /^lib\/api\/media\.ts$/,
  /^lib\/api\/media-library\.ts$/,
  /^lib\/api\/media\/history\.ts$/,
  // create-tree 自身（hosting の型を使う）
  /^lib\/api\/github\/create-tree\.ts$/,
]

describe('同期先の低水準の部品は api/remote/ の外から import しない', () => {
  const files = walk(SRC)

  it('検査の対象に api/remote/ とメディアのファイルが含まれる（検査が空振りしていない）', () => {
    const rels = files.map(toRel)
    expect(rels).toContain('lib/api/remote/github-remote.ts')
    expect(rels).toContain('lib/api/media.ts')
  })

  it('許可されたファイル以外は、低水準の部品を import していない', () => {
    const violations: string[] = []
    for (const file of files) {
      const rel = toRel(file)
      if (ALLOWED_IMPORTERS.some((re) => re.test(rel))) continue
      for (const target of importTargets(file)) {
        if (RESTRICTED.some((re) => re.test(target))) violations.push(`${rel} -> ${target}`)
      }
    }
    expect(violations).toEqual([])
  })

  it('GitHub の応答の形は、api/remote/・メディア 3 ファイル・テスト基盤の外（src 全体）に無い', () => {
    // コメントを除いて検査する（説明文での言及は許す）。応答のプロパティを読む書き方を広く拾う
    const patterns = [
      /\.object\??\.sha/,
      /\[\s*['"]object['"]\s*\]/,
      /\btree\??\.sha\b/,
      /\bcommit\??\.sha\b/,
      /\.parents\b/,
      /\.default_branch\b/,
      /\.truncated\b/,
      /x-ratelimit/i,
    ]
    const stripComments = (text: string) =>
      text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
    const exempt = [
      /^lib\/api\/remote\//,
      /^lib\/api\/media(\.ts|-library\.ts|\/history\.ts)$/,
      /^lib\/api\/github\/rate-limit\.ts$/, // レスポンスヘッダの解析（純粋層）。remote が呼ぶ
      /^lib\/media\/library-controller\.svelte\.ts$/, // メディアライブラリ自身の `truncated`（PR 11）
      /^components\/views\/MediaLibraryView\.svelte$/,
      /\/__tests__\//,
    ]
    const hits: string[] = []
    for (const file of files) {
      const rel = toRel(file)
      if (exempt.some((re) => re.test(rel))) continue
      const text = stripComments(readFileSync(file, 'utf8'))
      for (const p of patterns) if (p.test(text)) hits.push(`${rel}: ${p}`)
    }
    expect(hits).toEqual([])
  })
})
