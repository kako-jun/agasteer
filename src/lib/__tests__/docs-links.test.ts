/**
 * ユーザーガイド・README の相対リンクと見出しの検査（#384 PR 12b・設計書 §4.14）。
 *
 * - 相対リンク（Markdown のリンク・画像、README の `<img src>`・`<a href>`）の先のファイルがあり、`#` 以降のアンカーが
 *   先のファイルの見出しから GitHub の規則で作ったアンカーにあること（コードブロックとインラインコードの中は除く）
 * - まだ置いていない GitLab の画面の画像（`gitlab-k*.webp`）へリンクしていないこと（手順書では「置く予定の場所」を文で書く）
 * - GitLab の手順書の日英の見出しの並びが揃い、`scopeMissing` が案内する「トークンの権限」の節があること
 * - 公開ページの説明（`index.html` の meta）と PWA の説明（`vite.config.ts` の manifest）が GitLab も挙げること
 *
 * 今の main で切れているリンクは無い（除外の一覧は空。切れたものが見つかったら、ここに理由つきで足すのではなく直す）。
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { anchorsOf, headingsOf, linesOutsideCode, readText } from './markdown-anchors'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const GUIDE = join(ROOT, 'docs/user-guide')

function markdownFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return markdownFiles(path)
    return path.endsWith('.md') ? [path] : []
  })
}

const FILES = [...markdownFiles(GUIDE), join(ROOT, 'README.md'), join(ROOT, 'README.ja.md')]

/** 相対リンクの先（コードの中を除く）。http(s)・mailto は対象外 */
function relativeLinksOf(file: string): string[] {
  const out: string[] = []
  for (const raw of linesOutsideCode(readText(file))) {
    const line = raw.replace(/`[^`]*`/g, '')
    for (const m of line.matchAll(/!?\[[^\]]*\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g)) out.push(m[1])
    for (const m of line.matchAll(/\b(?:src|href)="([^"]+)"/g)) out.push(m[1])
  }
  return out.filter((t) => !/^(https?:|mailto:)/.test(t))
}

/** 切れている理由（無ければ null） */
function brokenReason(file: string, link: string): string | null {
  const [path, anchor] = link.split('#')
  const target = path ? resolve(dirname(file), decodeURI(path)) : file
  if (!existsSync(target)) return 'ファイルが無い'
  if (anchor === undefined || !target.endsWith('.md')) return null
  return anchorsOf(readText(target)).has(decodeURIComponent(anchor)) ? null : 'アンカーが無い'
}

describe('ユーザーガイドと README の相対リンク', () => {
  it('検査の対象がある（ガイドの日英と README）', () => {
    expect(FILES.length).toBeGreaterThan(20)
    expect(FILES.flatMap(relativeLinksOf).length).toBeGreaterThan(100)
  })

  it.each(FILES.map((f) => [f.slice(ROOT.length + 1), f]))(
    '%s の相対リンクとアンカーが切れていない',
    (_name, file) => {
      const broken = relativeLinksOf(file)
        .map((link) => ({ link, reason: brokenReason(file, link) }))
        .filter((b) => b.reason !== null)
      expect(broken).toEqual([])
    }
  )

  it('まだ置いていない GitLab の画面の画像（gitlab-k*.webp）へリンクしない', () => {
    for (const file of FILES) {
      expect(relativeLinksOf(file).filter((l) => /gitlab-k\d+\.webp/.test(l))).toEqual([])
    }
  })
})

describe('GitLab の手順書の見出し', () => {
  const ja = headingsOf(readText(join(GUIDE, 'ja/gitlab-setup.md')))
  const en = headingsOf(readText(join(GUIDE, 'en/gitlab-setup.md')))

  it('日英で見出しの数と階層の並びが同じ', () => {
    expect(en.map((h) => h.level)).toEqual(ja.map((h) => h.level))
  })

  it('「トークンの権限」の節がある（scopeMissing の文言が案内する先）', () => {
    expect(ja.some((h) => h.level === 2 && h.text.includes('トークンの権限'))).toBe(true)
    expect(en.some((h) => h.level === 2 && h.text.includes('Token permissions'))).toBe(true)
  })
})

describe('公開ページの説明と PWA の説明', () => {
  it('index.html の description・og・twitter の説明が GitLab も挙げる', () => {
    const html = readText(join(ROOT, 'index.html'))
    const contents = [...html.matchAll(/<meta\s+(?:name|property)="([^"]+)"\s+content="([^"]*)"/g)]
      .filter((m) => /description|title/.test(m[1]))
      .map((m) => m[2])
    expect(contents.length).toBeGreaterThanOrEqual(4)
    for (const content of contents) expect(content).toContain('GitLab')
  })

  it('vite.config.ts の manifest の description が GitLab も挙げる', () => {
    const config = readText(join(ROOT, 'vite.config.ts'))
    const m = config.match(/manifest:\s*\{[\s\S]*?description:\s*'([^']*)'/)
    expect(m?.[1]).toContain('GitLab')
    expect(m?.[1]).toContain('GitHub')
  })
})
