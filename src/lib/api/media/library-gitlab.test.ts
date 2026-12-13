/**
 * メディアライブラリの純粋層の、GitLab に関わる部分（#383 PR 11b。設計書 §4.12）
 *
 * GitHub の挙動（一覧の変換・孤児検出のスキャン・大きさの表示）は `library.test.ts` が固定している（期待値は変えない）。
 * ここでは GitLab で足したもの（参照の照合キー）を固定する。
 */
import { describe, expect, it } from 'vitest'
import { collectMediaReferenceKeys, mediaReferenceKey } from './library'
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
