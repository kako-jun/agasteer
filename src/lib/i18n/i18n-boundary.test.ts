/**
 * `_`（翻訳関数）を svelte-i18n から直接 import しない静的検査（#379・設計書 §3.4）
 *
 * 文言の `{provider}`（同期先の表示名）は `lib/i18n/index.ts` が `_` を包む 1 か所で、全メッセージに
 * 常に渡す。svelte-i18n の `_` を直接使うと `{provider}` が渡らず、文言がそのまま例外になる
 * （「The intl string context variable "provider" was not provided」）。
 * `locale`・`getLocaleFromNavigator` など `_` 以外の import は対象外。
 */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const SRC = join(process.cwd(), 'src')
/** `_` を svelte-i18n から import してよい唯一のファイル */
const ALLOWED = new Set(['lib/i18n/index.ts'])

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name === 'node_modules') continue
      walk(p, out)
    } else if (/\.(ts|svelte)$/.test(name) && !/\.test\.ts$/.test(name)) {
      out.push(p)
    }
  }
  return out
}

/** `import { … } from 'svelte-i18n'` のうち、取り込む名前に `_`（別名含む）がある */
const IMPORT_FROM_SVELTE_I18N = /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]svelte-i18n['"]/g

describe('翻訳関数 _ の import 元', () => {
  it('svelte-i18n から `_` を直接 import しているファイルは lib/i18n/index.ts だけ', () => {
    const offenders: string[] = []
    for (const file of walk(SRC)) {
      const rel = relative(SRC, file).replaceAll('\\', '/')
      if (ALLOWED.has(rel)) continue
      const text = readFileSync(file, 'utf8')
      for (const m of text.matchAll(IMPORT_FROM_SVELTE_I18N)) {
        const names = m[1].split(',').map((n) => n.trim().split(/\s+as\s+/)[0])
        if (names.some((n) => n === '_' || n === 'format' || n === 't')) offenders.push(rel)
      }
    }
    expect(offenders).toEqual([])
  })

  it('検査が空振りでない: lib/i18n/index.ts は svelte-i18n から `_` を取り込んで包んでいる', () => {
    const text = readFileSync(join(SRC, 'lib/i18n/index.ts'), 'utf8')
    expect([...text.matchAll(IMPORT_FROM_SVELTE_I18N)].some((m) => /\b_\b/.test(m[1]))).toBe(true)
  })
})
