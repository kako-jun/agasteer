/**
 * import 制限の静的検査（#360 PR 5・#377、メディアは #383 PR 11a。設計書 gitlab-design.md §1.1・§2.2）
 *
 * 同期先に依存する低水準の部品（リクエストの組み立て＝`api/hosting/`、tree 作成の再送＝`api/github/create-tree`）を
 * import してよいのは、`api/remote/`（GitHub 版 `SyncRemote` とそのメディアの操作）だけ。
 * 上の層（actions・stores・sync・diagnostics・api の同期・メディア）は `api/remote/` を通す。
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

/** メディアの上の層が `api/remote` から import してよいもの（窓口と型だけ） */
const MEDIA_UPPER_ALLOWED = ['lib/api/remote/media-remote', 'lib/api/remote/media-types']

/** 低水準の部品を import してよいファイル */
const ALLOWED_IMPORTERS = [
  /^lib\/api\/remote\//,
  /^lib\/api\/hosting\//,
  // create-tree 自身（hosting の型を使う）
  /^lib\/api\/github\/create-tree\.ts$/,
]

describe('同期先の低水準の部品は api/remote/ の外から import しない', () => {
  const files = walk(SRC)

  it('検査の対象に api/remote/ とメディアのファイルが含まれる（検査が空振りしていない）', () => {
    const rels = files.map(toRel)
    expect(rels).toContain('lib/api/remote/github-remote.ts')
    expect(rels).toContain('lib/api/remote/github-media.ts')
    expect(rels).toContain('lib/api/media.ts')
    expect(rels).toContain('lib/api/media-library.ts')
  })

  it('メディアの上の層は、同期先の低水準の部品と GitHub 版のメディアの手順を import しない（#383）', () => {
    // メディアの通信は `api/remote` の窓口（`createMediaRemote`・`SyncRemote.media`）だけを通す。
    // 同期の本体（tree・Push・まとめ取り・jszip）を読み込まないよう、上の層は `remote/media-remote`
    // （と型の `remote/media-types`）から取る。`api/remote` の index は `github-remote`（同期の本体）を
    // 再公開しているので、窓口として許さない
    const mediaUpper = files
      .map(toRel)
      .filter((rel) => /^lib\/api\/media(\.ts|-library\.ts|\/)/.test(rel))
    // 入口 `media.ts` と、役割ごとに分けた本体（#417）がすべて検査の対象に入っている
    expect(mediaUpper).toEqual(
      expect.arrayContaining([
        'lib/api/media.ts',
        'lib/api/media/config.ts',
        'lib/api/media/upload.ts',
        'lib/api/media/fetch-cache.ts',
      ])
    )
    // import 先の正規化が効いている（窓口の import を拾えている）ことを先に確かめる。
    // 窓口を呼ぶのは分けた本体（確保・アップロードと、取得）
    expect(importTargets(join(SRC, 'lib/api/media/upload.ts'))).toContain(
      'lib/api/remote/media-remote'
    )
    expect(importTargets(join(SRC, 'lib/api/media/fetch-cache.ts'))).toContain(
      'lib/api/remote/media-remote'
    )
    const forbidden = [
      /^lib\/api\/hosting(\/|$)/,
      /^lib\/api\/github(\/|\.ts$|$)/,
      /^lib\/api\/remote(\/|$)/,
    ]
    const violations: string[] = []
    for (const rel of mediaUpper) {
      for (const target of importTargets(join(SRC, rel))) {
        // 窓口（`media-remote`）と型（`media-types`）だけ許す。index と個々の実装ファイルは許さない
        if (MEDIA_UPPER_ALLOWED.includes(target)) continue
        if (forbidden.some((re) => re.test(target))) violations.push(`${rel} -> ${target}`)
      }
    }
    expect(violations).toEqual([])
  })

  it('GitHub 版のメディアの手順（github-media・github-media-history）は api/remote/ の外から import しない', () => {
    const violations: string[] = []
    for (const file of files) {
      const rel = toRel(file)
      if (/^lib\/api\/remote\//.test(rel)) continue
      for (const target of importTargets(file)) {
        if (/^lib\/api\/remote\/github-media(-history)?$/.test(target)) {
          violations.push(`${rel} -> ${target}`)
        }
      }
    }
    expect(violations).toEqual([])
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

  it('GitHub の応答の形は、api/remote/・テスト基盤の外（src 全体）に無い', () => {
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
      /^lib\/api\/github\/rate-limit\.ts$/, // レスポンスヘッダの解析（純粋層）。remote が呼ぶ
      // メディアライブラリ自身の `truncated`（`MediaListResult`・`MediaListRemoteResult` の項目。GitHub の応答ではない）
      /^lib\/api\/media-library\.ts$/,
      /^lib\/media\/library-controller\.svelte\.ts$/,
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

describe('メディアの本体（media/config・upload・fetch-cache）の import の向き（#417）', () => {
  const files = walk(SRC)
  const ENTRY = 'lib/api/media'
  const CONFIG = 'lib/api/media/config'
  const UPLOAD = 'lib/api/media/upload'
  const FETCH_CACHE = 'lib/api/media/fetch-cache'
  const BODIES = [CONFIG, UPLOAD, FETCH_CACHE]
  const targetsOf = (rel: string) => importTargets(join(SRC, rel))

  it('import 先の正規化が効いている（入口から config・upload・fetch-cache を拾えている）', () => {
    // 下の検査が空振りしていないことを先に確かめる
    const fromEntry = targetsOf('lib/api/media.ts')
    expect(fromEntry).toContain(CONFIG)
    expect(fromEntry).toContain(UPLOAD)
    expect(fromEntry).toContain(FETCH_CACHE)
  })

  it('本体を import するのは、入口 media.ts と本体どうし（upload・fetch-cache）だけ', () => {
    // 外は入口 `api/media` から読む。本体を直接読むと、入口で公開を絞った意味がなくなる
    const allowed = ['lib/api/media.ts', 'lib/api/media/upload.ts', 'lib/api/media/fetch-cache.ts']
    const violations: string[] = []
    for (const file of files) {
      const rel = toRel(file)
      if (allowed.includes(rel)) continue
      for (const target of importTargets(file)) {
        if (BODIES.includes(target)) violations.push(`${rel} -> ${target}`)
      }
    }
    expect(violations).toEqual([])
  })

  it('config は upload・fetch-cache・入口を import しない（結果の型と判定だけの土台）', () => {
    const bad = targetsOf('lib/api/media/config.ts').filter((t) =>
      [UPLOAD, FETCH_CACHE, ENTRY].includes(t)
    )
    expect(bad).toEqual([])
  })

  it('fetch-cache は upload・入口を import しない（upload → fetch-cache の一方向）', () => {
    const bad = targetsOf('lib/api/media/fetch-cache.ts').filter((t) => [UPLOAD, ENTRY].includes(t))
    expect(bad).toEqual([])
  })

  it('upload は入口を import しない（入口 → 本体の一方向）', () => {
    const bad = targetsOf('lib/api/media/upload.ts').filter((t) => t === ENTRY)
    expect(bad).toEqual([])
  })
})
