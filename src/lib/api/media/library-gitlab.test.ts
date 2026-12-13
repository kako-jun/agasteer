/**
 * メディアライブラリの純粋層の、GitLab に関わる部分（#383 PR 11b。設計書 §4.12）
 *
 * GitHub の挙動（一覧の変換・孤児検出のスキャン・大きさの表示）は `library.test.ts` が固定している（期待値は変えない）。
 * ここでは GitLab で足したもの（大きさの分からない一覧・参照の照合キー・GB の単位）を固定する。
 */
import { describe, expect, it } from 'vitest'
import {
  collectMediaReferenceKeys,
  formatMediaSize,
  mediaReferenceKey,
  treeItemToMediaAsset,
} from './library'
import { GITLAB_MEDIA_URL_FORMAT } from './media-url'
import { buildRawMediaUrl } from './naming'

const FILE = '20261201-abcdef12-photo.png'

describe('mediaReferenceKey（孤児検出の照合キー）', () => {
  it('GitLab の URL はプロジェクトのパスの部分だけ小文字にする（ファイル名はそのまま）', () => {
    const url = GITLAB_MEDIA_URL_FORMAT.build(
      'Group/Sub/Notes-media',
      '20261201-abcdef12-Photo.PNG'
    )
    expect(mediaReferenceKey(url)).toBe(
      'https://gitlab.com/group/sub/notes-media/-/raw/main/20261201-abcdef12-Photo.PNG'
    )
  })

  it('大文字小文字だけが違う GitLab の URL は同じキー、ファイル名が違えば別のキー', () => {
    const a = GITLAB_MEDIA_URL_FORMAT.build('Group/Notes-media', FILE)
    const b = GITLAB_MEDIA_URL_FORMAT.build('group/notes-media', FILE)
    const c = GITLAB_MEDIA_URL_FORMAT.build('group/notes-media', FILE.toUpperCase())
    expect(mediaReferenceKey(a)).toBe(mediaReferenceKey(b))
    expect(mediaReferenceKey(c)).not.toBe(mediaReferenceKey(b))
  })

  it('GitHub の URL とどの形式でもない文字列はそのまま（GitHub の照合は今までどおり完全一致）', () => {
    const github = buildRawMediaUrl('Owner/Repo-media', FILE)
    expect(mediaReferenceKey(github)).toBe(github)
    expect(mediaReferenceKey('https://example.com/A.png')).toBe('https://example.com/A.png')
  })
})

describe('collectMediaReferenceKeys', () => {
  it('本文の参照を照合キーにして集める（GitLab は小文字のパス、GitHub はそのまま）', () => {
    const gitlab = GITLAB_MEDIA_URL_FORMAT.build('Group/Notes-media', FILE)
    const github = buildRawMediaUrl('Owner/repo-media', FILE)
    const keys = collectMediaReferenceKeys([`![a](${gitlab}) と ${github}。`])
    expect([...keys].sort()).toEqual(
      [GITLAB_MEDIA_URL_FORMAT.build('group/notes-media', FILE), github].sort()
    )
  })
})

describe('formatMediaSize の GB（GitLab のメディアの容量の目安）', () => {
  const MiB = 1024 * 1024
  const GiB = 1024 * MiB

  it.each([
    [GiB - 1, '1024 MB'],
    [GiB, '1.0 GB'],
    [1.5 * GiB, '1.5 GB'],
    [10 * GiB, '10 GB'],
    [123.4 * GiB, '123 GB'],
  ])('%d バイトは %s', (bytes, text) => {
    expect(formatMediaSize(bytes)).toBe(text)
  })

  it('GitHub のメディアの上限（100MB）までの表示は MB のまま', () => {
    expect(formatMediaSize(100 * MiB)).toBe('100 MB')
    expect(formatMediaSize(1023 * MiB)).toBe('1023 MB')
  })
})

describe('一覧の大きさが分からない（GitLab の tree）', () => {
  const build = (name: string) => GITLAB_MEDIA_URL_FORMAT.build('g/p-media', name)

  it('size が null のエントリは null のまま（0 にしない）', () => {
    expect(
      treeItemToMediaAsset({ path: FILE, type: 'blob', sha: 's1', size: null }, build)
    ).toEqual({ name: FILE, path: FILE, size: null, sha: 's1', rawUrl: build(FILE) })
  })

  it('size が 0 のエントリは 0（空のファイル。null と取り違えない）', () => {
    expect(
      treeItemToMediaAsset({ path: FILE, type: 'blob', sha: 's1', size: 0 }, build)?.size
    ).toBe(0)
  })

  it('formatMediaSize(null) は空文字、0 は「0 B」', () => {
    expect(formatMediaSize(null)).toBe('')
    expect(formatMediaSize(0)).toBe('0 B')
  })
})
