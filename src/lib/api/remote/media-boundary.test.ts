/**
 * メディアの境界の静的検査（#383 PR 11a・11b。設計書 gitlab-design.md §4.11・§4.12）
 *
 * - GitHub の raw URL の部品（`parseRawMediaUrl`・`RAW_MEDIA_URL_SCAN_PATTERN`・`buildRawMediaUrl`）は、
 *   形式の振り分け（`media/media-url.ts`）の外で使わない。URL の同期先は URL のホストで決めるので、
 *   上の層が GitHub の形を直に読み書きすると、11b で GitLab の形式を足しても読めない
 * - 窓口 `remote/media-remote.ts` は、同期の本体（`github-remote`・`gitlab-remote`）・jszip・
 *   Push・Pull の部品を推移的にも読み込まない（設計書 §4.11 の「設計書からの差（3）」）
 *
 * ESLint は無い（依存を足さない）ので、ソースを読んで検査する（`import-boundary.test.ts` と同じ方式）。
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

const SRC = resolve(__dirname, '../../..')
const toRel = (file: string) => relative(SRC, file).split(sep).join('/')

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) {
      if (name === 'node_modules' || name === '__tests__') continue
      walk(full, out)
    } else if (/\.(ts|svelte)$/.test(name) && !/\.test\.ts$/.test(name)) {
      out.push(full)
    }
  }
  return out
}

/** コメントを除く（説明文での言及は許す） */
const stripComments = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')

describe('GitHub の raw URL の部品は、形式の振り分けの外で使わない', () => {
  const files = walk(SRC)

  function usersOf(identifier: string): string[] {
    const re = new RegExp(`\\b${identifier}\\b`)
    return files
      .filter((file) => re.test(stripComments(readFileSync(file, 'utf8'))))
      .map(toRel)
      .sort()
  }

  it('検査が空振りしていない（定義元が見つかる）', () => {
    expect(usersOf('parseRawMediaUrl')).toContain('lib/api/media/naming.ts')
  })

  it.each(['parseRawMediaUrl', 'RAW_MEDIA_URL_SCAN_PATTERN'])(
    '%s は media/naming.ts・media/media-url.ts の外で使わない',
    (identifier) => {
      const allowed = ['lib/api/media/naming.ts', 'lib/api/media/media-url.ts']
      expect(usersOf(identifier).filter((rel) => !allowed.includes(rel))).toEqual([])
    }
  )

  // #383 PR 11b: 一覧の URL の組み立てを必須の引数にし、media/library.ts の省略時の GitHub の raw URL をやめた
  it('buildRawMediaUrl は、形式の定義・GitHub 版の外で使わない', () => {
    const allowed = [
      'lib/api/media/naming.ts',
      'lib/api/media/media-url.ts',
      'lib/api/remote/github-media.ts',
    ]
    expect(usersOf('buildRawMediaUrl').filter((rel) => !allowed.includes(rel))).toEqual([])
  })
})

describe('窓口 remote/media-remote.ts は同期の本体を推移的にも読み込まない', () => {
  /** import 先（相対はファイルへ解決して src からの相対パス、bare はそのまま） */
  function importsOf(file: string): string[] {
    const text = stripComments(readFileSync(file, 'utf8'))
    const re = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g
    const out: string[] = []
    let m: RegExpExecArray | null
    while ((m = re.exec(text))) {
      const spec = m[1]
      if (!spec.startsWith('.')) {
        out.push(spec)
        continue
      }
      const base = resolve(dirname(file), spec)
      const candidate = [`${base}.ts`, `${base}.svelte.ts`, join(base, 'index.ts'), base].find(
        (p) => existsSync(p) && statSync(p).isFile()
      )
      if (!candidate) throw new Error(`unresolved import ${spec} in ${toRel(file)}`)
      out.push(candidate)
    }
    return out
  }

  function transitiveImports(entry: string): Set<string> {
    const seen = new Set<string>()
    const bare = new Set<string>()
    const stack = [entry]
    while (stack.length > 0) {
      const file = stack.pop()!
      if (seen.has(file)) continue
      seen.add(file)
      for (const target of importsOf(file)) {
        if (target.startsWith('/')) stack.push(target)
        else bare.add(target)
      }
    }
    return new Set([...[...seen].map(toRel), ...bare])
  }

  const reached = transitiveImports(join(SRC, 'lib/api/remote/media-remote.ts'))

  it('検査が空振りしていない（GitHub 版・GitLab 版のメディアの操作まで辿れている）', () => {
    expect(reached).toContain('lib/api/remote/github-media.ts')
    expect(reached).toContain('lib/api/remote/github-media-history.ts')
    expect(reached).toContain('lib/api/remote/gitlab-media.ts')
  })

  it('github-remote・gitlab-remote・jszip・Push・Pull の部品が含まれない', () => {
    const forbidden = [
      /^lib\/api\/remote\/github-remote\.ts$/,
      /^lib\/api\/remote\/gitlab-remote\.ts$/,
      /^jszip$/,
      /^lib\/api\/github\/(push|pull)-[^/]+\.ts$/,
    ]
    expect([...reached].filter((r) => forbidden.some((re) => re.test(r)))).toEqual([])
  })
})
