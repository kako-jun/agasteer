/**
 * 保存値（`settings.repoName`）を生のまま読んでよい場所の静的検査（#378・設計書 §2.3「再発させない仕組み」）
 *
 * 保存値は URL かもしれない。キー・API のパス・切替の判定・設定済みの判定に生のまま使うと、
 * 例外にならず「別のリポ」として静かに動く。読んでよいのは、同期先のモジュール
 * （`sync/sync-target.ts`）・設定の読み書き（`data/storage.ts`・旧 DB 名を作る `data/offline-migration.ts`）・
 * 設定画面の入力欄（`GitHubSettings.svelte`）だけ。それ以外は `getSyncTarget(settings)`・
 * `isSyncConfigured(settings)` を通す。
 *
 * このリポには ESLint が無い（依存を足さない）ので、ESLint の `no-restricted-syntax` の代わりに
 * ここで検査する（`api/remote/import-boundary.test.ts` と同じ流儀）。
 */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const SRC = join(process.cwd(), 'src')

/** 生の保存値を読んでよいファイル（src からの相対パス） */
const ALLOWED = new Set([
  'lib/sync/sync-target.ts',
  'lib/data/storage.ts',
  'lib/data/offline-migration.ts',
  'components/settings/GitHubSettings.svelte',
])

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue
      walk(p, out)
    } else if (/\.(ts|svelte)$/.test(name) && !/\.test\.ts$/.test(name)) {
      out.push(p)
    }
  }
  return out
}

/** コメントを除く（コメントの文章は検査しない。行番号を保つため改行は残す） */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

// `.repoName` の参照全般（変数名が settings でなくても捕まえる）。直前が `)` のもの（`getSyncTarget(settings).repoName`）は
// 同期先の窓口を通した読み取りなので対象外
const RAW_READ = /(?<![)\]])\??\.repoName\b/
// `const { repoName } = settings` のような分割代入
const DESTRUCTURE = /\{[^}]*\brepoName\b[^}]*\}\s*=\s*\$?[A-Za-z_.]*[sS]ettings\b/

/** 許可ファイルの外で `.repoName` を読んでよい行（正規表現・理由つき） */
const ALLOWED_LINES: { file: string; pattern: RegExp; reason: string }[] = [
  {
    file: 'lib/pane-actions-factory.svelte.ts',
    pattern: /payload\.repoName/,
    reason:
      '設定画面が確定して渡す保存値（payload）。切替の判定は getSyncTarget({ repoName: payload.repoName }) の key で行う',
  },
]

describe('settings.repoName を生のまま読む場所', () => {
  const files = walk(SRC)

  it('検査の対象を見つけられている', () => {
    expect(files.length).toBeGreaterThan(100)
    for (const allowed of ALLOWED) {
      expect(files.map((f) => relative(SRC, f))).toContain(allowed)
    }
  })

  it('許可したファイルの外では読まない（getSyncTarget(settings) を通す）', () => {
    const offenders: string[] = []
    for (const file of files) {
      const rel = relative(SRC, file)
      if (ALLOWED.has(rel)) continue
      const lines = stripComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, i) => {
        if (ALLOWED_LINES.some((a) => a.file === rel && a.pattern.test(line))) return
        if (RAW_READ.test(line) || DESTRUCTURE.test(line))
          offenders.push(`${rel}:${i + 1}: ${line.trim()}`)
      })
    }
    expect(offenders).toEqual([])
  })

  it('検査の正規表現が、読み取りの典型形を捕まえる（検査の空振り防止）', () => {
    for (const bad of [
      'settings.repoName',
      'settings.value.repoName',
      '$settings.repoName',
      'loadedSettings.repoName',
      'data.settings?.repoName',
      'this.settings.repoName',
    ]) {
      expect(RAW_READ.test(`const x = ${bad}`)).toBe(true)
    }
    expect(DESTRUCTURE.test('const { token, repoName } = settings')).toBe(true)
    // 同期先の窓口を通した読み取りは対象外
    expect(RAW_READ.test('s.repoName')).toBe(true)
    expect(RAW_READ.test('target.repoName')).toBe(true)
    expect(RAW_READ.test('getSyncTarget(settings).repoName')).toBe(false)
  })
})
