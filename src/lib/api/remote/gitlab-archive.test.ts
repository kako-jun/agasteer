/**
 * GitLab のまとめ取り（archive.zip）の純粋層（#382）。先頭の 1 段の外し方・範囲の絞り込み・blob SHA の照合
 */
import { describe, expect, it } from 'vitest'
import JSZip from 'jszip'
import { extractArchive, matchArchiveBlobs, stripArchiveRoot } from './gitlab-archive'
import { calculateGitBlobShaFromBytes } from '../github/sha'

const enc = (s: string) => new TextEncoder().encode(s)

async function zipOf(files: Record<string, Uint8Array | string>, folders: string[] = []) {
  const zip = new JSZip()
  for (const f of folders) zip.folder(f)
  for (const [name, body] of Object.entries(files)) zip.file(name, body)
  return zip.generateAsync({ type: 'uint8array' })
}

describe('stripArchiveRoot', () => {
  it('全エントリに共通の先頭 1 段を外す（複合名でも名前は見ない）。ディレクトリのエントリは含めない', () => {
    const root = 'proj-abc-abc-.agasteer-notes'
    const out = stripArchiveRoot([
      `${root}/`,
      `${root}/.agasteer/`,
      `${root}/.agasteer/notes/`,
      `${root}/.agasteer/notes/a/x.md`,
      `${root}/.agasteer/notes/metadata.json`,
    ])
    expect(out && [...out.values()]).toEqual([
      '.agasteer/notes/a/x.md',
      '.agasteer/notes/metadata.json',
    ])
  })

  it('先頭の段が違う名前が混ざる・段が 1 つだけの名前がある・空の一覧は null', () => {
    expect(stripArchiveRoot(['r1/a.md', 'r2/b.md'])).toBeNull()
    expect(stripArchiveRoot(['r1/a.md', 'top.md'])).toBeNull()
    expect(stripArchiveRoot(['/abs.md'])).toBeNull()
    expect(stripArchiveRoot([])).toBeNull()
  })
})

describe('extractArchive', () => {
  it('先頭の 1 段の名前が何であっても、リポジトリ内のフルパスで返す。範囲の外は返さない', async () => {
    for (const root of ['project-1-1-.agasteer-notes', 'まったく別の名前', 'x']) {
      const bytes = await zipOf(
        {
          [`${root}/.agasteer/notes/a/x.md`]: 'hello',
          [`${root}/.agasteer/notes/metadata.json`]: '{}',
          [`${root}/.agasteer/archive/old.md`]: 'old',
          [`${root}/README.md`]: 'r',
        },
        [root]
      )
      const out = await extractArchive(
        bytes,
        '.agasteer/notes',
        new Set([
          '.agasteer/notes/a/x.md',
          '.agasteer/notes/metadata.json',
          // 範囲の外は、欲しい path に入っていても返さない
          '.agasteer/archive/old.md',
          'README.md',
        ])
      )
      expect(out && [...out.keys()].sort()).toEqual([
        '.agasteer/notes/a/x.md',
        '.agasteer/notes/metadata.json',
      ])
      expect(new TextDecoder().decode(out!.get('.agasteer/notes/a/x.md'))).toBe('hello')
    }
  })

  it('範囲の名前の前方一致だけで拾わない（`.agasteer/notes-old/` は `.agasteer/notes` の下でない）', async () => {
    const bytes = await zipOf({ 'r/.agasteer/notes-old/a.md': 'x', 'r/.agasteer/notes/b.md': 'y' })
    const out = await extractArchive(
      bytes,
      '.agasteer/notes',
      new Set(['.agasteer/notes-old/a.md', '.agasteer/notes/b.md'])
    )
    expect(out && [...out.keys()]).toEqual(['.agasteer/notes/b.md'])
  })

  it('バイト列をそのまま返す（BOM・CRLF・不正な UTF-8・空）', async () => {
    const files = {
      'r/.agasteer/notes/bom.md': new Uint8Array([0xef, 0xbb, 0xbf, 0x61]),
      'r/.agasteer/notes/crlf.md': enc('a\r\nb\r\n'),
      'r/.agasteer/notes/bad.md': new Uint8Array([0xff, 0xfe, 0x41]),
      'r/.agasteer/notes/empty.md': new Uint8Array(),
    }
    const out = await extractArchive(
      await zipOf(files),
      '.agasteer/notes',
      new Set(Object.keys(files).map((n) => n.slice(2)))
    )
    for (const [name, body] of Object.entries(files)) {
      expect([...out!.get(name.slice(2))!]).toEqual([...body])
    }
  })

  it('zip として読めないバイト列・先頭の段がそろわない zip は null（例外を投げない）', async () => {
    const all = new Set(['.agasteer/notes/a.md', '.agasteer/notes/b.md'])
    expect(await extractArchive(enc('not a zip'), '.agasteer/notes', all)).toBeNull()
    const mixed = await zipOf({ 'r1/.agasteer/notes/a.md': 'a', 'r2/.agasteer/notes/b.md': 'b' })
    expect(await extractArchive(mixed, '.agasteer/notes', all)).toBeNull()
    // 先頭の段がそろわないエントリが欲しい path の外でも、形の確かめは全エントリで行う
    expect(
      await extractArchive(mixed, '.agasteer/notes', new Set(['.agasteer/notes/a.md']))
    ).toBeNull()
  })

  it('欲しい path のエントリだけを返す（範囲の下でも、欲しくないものは伸長しない）', async () => {
    const bytes = await zipOf({
      'r/.agasteer/notes/a.md': 'a',
      'r/.agasteer/notes/b.md': 'b',
      'r/.agasteer/notes/metadata.json': '{}',
    })
    const out = await extractArchive(bytes, '.agasteer/notes', new Set(['.agasteer/notes/b.md']))
    expect(out && [...out.keys()]).toEqual(['.agasteer/notes/b.md'])
    expect(await extractArchive(bytes, '.agasteer/notes', new Set())).toEqual(new Map())
  })
})

/** a.md と、データ部の先頭を予約のブロック型（BTYPE=11）にして伸長できなくした b.md の zip */
async function zipWithBrokenB(): Promise<Uint8Array> {
  const body = 'x'.repeat(200)
  const zip = new JSZip()
  zip.file('r/.agasteer/notes/a.md', 'a')
  zip.file('r/.agasteer/notes/b.md', body)
  const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
  // b.md のローカルヘッダを探し、データ部の先頭を予約のブロック型（BTYPE=11）にする
  const name = enc('r/.agasteer/notes/b.md')
  let at = -1
  for (let i = 0; i + 30 + name.length <= bytes.length; i++) {
    if (bytes[i] !== 0x50 || bytes[i + 1] !== 0x4b || bytes[i + 2] !== 3 || bytes[i + 3] !== 4)
      continue
    const nameLen = bytes[i + 26] | (bytes[i + 27] << 8)
    const extraLen = bytes[i + 28] | (bytes[i + 29] << 8)
    const got = bytes.slice(i + 30, i + 30 + nameLen)
    if (nameLen === name.length && got.every((b, k) => b === name[k])) {
      at = i + 30 + nameLen + extraLen
      break
    }
  }
  expect(at).toBeGreaterThan(0)
  const broken = bytes.slice()
  broken[at] = 0xff
  return broken
}

describe('extractArchive: 中身の壊れたエントリ', () => {
  it('欲しいエントリが伸長できない（deflate のデータ部の破損）zip は null（例外を投げない）', async () => {
    const broken = await zipWithBrokenB()
    expect(
      await extractArchive(
        broken,
        '.agasteer/notes',
        new Set(['.agasteer/notes/a.md', '.agasteer/notes/b.md'])
      )
    ).toBeNull()
  })

  it('壊れたエントリが欲しい path に無ければ、伸長しないので欲しいものは使える', async () => {
    const out = await extractArchive(
      await zipWithBrokenB(),
      '.agasteer/notes',
      new Set(['.agasteer/notes/a.md'])
    )
    expect(out && [...out.keys()]).toEqual(['.agasteer/notes/a.md'])
    expect(new TextDecoder().decode(out!.get('.agasteer/notes/a.md'))).toBe('a')
  })
})

describe('matchArchiveBlobs', () => {
  it('path と blob SHA が一致したものだけを blob SHA で返す（加工されたもの・zip に無いものは含めない）', async () => {
    const a = enc('a')
    const b = enc('b')
    const shaA = await calculateGitBlobShaFromBytes(a)
    const shaB = await calculateGitBlobShaFromBytes(b)
    const extracted = new Map([
      ['.agasteer/notes/a.md', a],
      // export の加工で中身が変わった（tree の SHA と合わない）
      ['.agasteer/notes/b.md', enc('b (export-subst)')],
    ])
    const out = await matchArchiveBlobs(extracted, [
      { path: '.agasteer/notes/a.md', sha: shaA },
      { path: '.agasteer/notes/b.md', sha: shaB },
      { path: '.agasteer/notes/missing.md', sha: 'f'.repeat(40) },
    ])
    expect([...out.keys()]).toEqual([shaA])
    expect(out.get(shaA)).toBe(a)
  })

  it('別の path に同じ中身があっても、その path で照合する（path の取り違えを使わない）', async () => {
    const a = enc('a')
    const shaA = await calculateGitBlobShaFromBytes(a)
    const out = await matchArchiveBlobs(new Map([['.agasteer/notes/other.md', a]]), [
      { path: '.agasteer/notes/a.md', sha: shaA },
    ])
    expect(out.size).toBe(0)
  })
})
