/**
 * メディア URL の形式の振り分け（`media-url.ts`）を使う側の境目（#383 PR 11a）
 *
 * 11b で GitLab の形式を `MEDIA_URL_FORMATS` に足したとき、プレビュー（`preview/media-resolve.ts`）と
 * 孤児検出（`collectMediaReferenceUrls`）が手を入れずに新しい形式を読めることを、偽の形式で固定する。
 * 偽の形式はモジュールの差し替えで足すので、毎回読み込み直す。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GITHUB_MEDIA_URL_FORMAT, type MediaUrlFormat } from '../media/media-url'
import { buildRawMediaUrl, RAW_MEDIA_URL_SCAN_PATTERN } from '../media/naming'
import { collectMediaReferenceUrls, mapTreeToMediaAssets } from '../media/library'

const GITHUB_URL = buildRawMediaUrl('owner/repo-media', '20260101-abcdef12-a.png')

/** 偽の形式: `fake://m/{repo…}/{file}` */
const FAKE_FORMAT: MediaUrlFormat = {
  provider: 'gitlab',
  build: (repoPath, fileName) => `fake://m/${repoPath}/${fileName}`,
  parse(url) {
    const m = /^fake:\/\/m\/([\w/-]+)\/([\w.-]+\.[A-Za-z0-9]+)$/.exec(url)
    return m ? { repoPath: m[1], path: m[2] } : null
  },
  scanPattern: /fake:\/\/m\/[\w/.-]+/g,
}

beforeEach(() => vi.resetModules())
afterEach(() => vi.doUnmock('../media/media-url'))

describe('プレビューは parseMediaUrl を通して種別とファイル名を決める', () => {
  it('parseMediaUrl が受ける URL なら、GitHub の形でなくても image・ファイル名を返す', async () => {
    vi.doMock('../media/media-url', async (importOriginal) => {
      const original = await importOriginal<typeof import('../media/media-url')>()
      return {
        ...original,
        parseMediaUrl: (url: string) => {
          const ref = FAKE_FORMAT.parse(url)
          return ref ? { provider: 'gitlab' as const, ...ref } : original.parseMediaUrl(url)
        },
      }
    })
    const { classifyPreviewMediaKind, previewMediaFileName } =
      await import('../../preview/media-resolve')
    expect(classifyPreviewMediaKind('fake://m/g/p-media/a.png')).toBe('image')
    expect(previewMediaFileName('fake://m/g/p-media/a.png')).toBe('a.png')
    // GitHub の URL は今までどおり
    expect(classifyPreviewMediaKind(GITHUB_URL)).toBe('image')
  })
})

describe('孤児検出は MEDIA_URL_FORMATS の形式をすべて拾う', () => {
  it('形式を足すと両方の形式の参照を拾い、同じ URL は 1 つにまとめる', async () => {
    vi.doMock('../media/media-url', async (importOriginal) => {
      const original = await importOriginal<typeof import('../media/media-url')>()
      return {
        ...original,
        MEDIA_URL_FORMATS: [original.GITHUB_MEDIA_URL_FORMAT, FAKE_FORMAT],
      }
    })
    const library = await import('../media/library')
    const fakeUrl = 'fake://m/g/p-media/b.png'
    const refs = library.collectMediaReferenceUrls([
      `![a](${GITHUB_URL}) と ${fakeUrl}。`,
      `再掲 ${fakeUrl} ${GITHUB_URL}`,
    ])
    expect([...refs].sort()).toEqual([GITHUB_URL, fakeUrl].sort())
  })
})

describe('GitHub の形式', () => {
  it('スキャン用のパターンは naming.ts のものそのもの（global）で、続けて呼んでも結果が同じ', () => {
    expect(GITHUB_MEDIA_URL_FORMAT.scanPattern).toBe(RAW_MEDIA_URL_SCAN_PATTERN)
    expect(GITHUB_MEDIA_URL_FORMAT.scanPattern.global).toBe(true)
    const contents = [`a ${GITHUB_URL} b`, `${GITHUB_URL}.`]
    const first = collectMediaReferenceUrls(contents)
    const second = collectMediaReferenceUrls(contents)
    expect([...first]).toEqual([GITHUB_URL])
    expect([...second]).toEqual([...first])
  })
})

describe('mapTreeToMediaAssets', () => {
  it('URL の組み立てを渡すと、rawUrl はその組み立ての値（GitHub の形を直に組まない）', () => {
    const assets = mapTreeToMediaAssets(
      [
        { path: '20260101-abcdef12-a.png', type: 'blob', sha: 's1', size: 1 },
        { path: 'dir', type: 'tree', sha: 's2' },
      ],
      'owner/repo-media',
      (fileName) => `custom://${fileName}`
    )
    expect(assets.map((a) => a.rawUrl)).toEqual(['custom://20260101-abcdef12-a.png'])
  })
})
