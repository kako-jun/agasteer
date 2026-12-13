/**
 * メディアの操作の境界（#383 PR 11a）。GitHub の通信そのものは `api/__tests__/media*.test.ts`（無変更）が固定する。
 * ここでは、窓口の振り分け・URL の組み立てと解析の入口・GitLab の「未対応」を固定する。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeSettings } from '../github/__tests__/fetch-mock'
import { buildRawMediaUrl } from '../media/naming'
import { MEDIA_URL_FORMATS, parseMediaUrl } from '../media/media-url'
import { createMediaRemote } from './media-remote'
import { GithubMedia } from './github-media'
import { GitLabMedia } from './gitlab-media'
import { GithubRemote } from './github-remote'
import { GitLabRemote } from './gitlab-remote'

afterEach(() => vi.unstubAllGlobals())

describe('createMediaRemote', () => {
  it('設定が GitHub なら GitHub 版。メディアリポは `{owner/repo}-media`（保存値が URL でも同じ）', () => {
    for (const repoName of ['owner/repo', 'https://github.com/owner/repo']) {
      const media = createMediaRemote(makeSettings({ repoName }))
      expect(media).toBeInstanceOf(GithubMedia)
      expect(media.provider).toBe('github')
      expect(media.repoPath).toBe('owner/repo-media')
      expect(media.buildUrl('20260101-abcdef12-a.png')).toBe(
        buildRawMediaUrl('owner/repo-media', '20260101-abcdef12-a.png')
      )
    }
  })

  it('SyncRemote.media は、createMediaRemote と同じメディアリポ・同じ URL を持つ', () => {
    const settings = makeSettings()
    const viaSync = new GithubRemote(settings).media
    const direct = createMediaRemote(settings)
    expect(viaSync).toBeInstanceOf(GithubMedia)
    expect(viaSync.repoPath).toBe(direct.repoPath)
    expect(viaSync.buildUrl('x.png')).toBe(direct.buildUrl('x.png'))
  })

  it('URL から読んだ同期先を渡すと、その同期先の版を作る（GitLab は 11a では未対応の版）', () => {
    expect(createMediaRemote(makeSettings(), 'github')).toBeInstanceOf(GithubMedia)
    expect(createMediaRemote(makeSettings(), 'gitlab')).toBeInstanceOf(GitLabMedia)
  })
})

describe('GitLab 版（PR 11a）は通信せずに「未対応」を返す', () => {
  const media = new GitLabRemote({ projectPath: 'group/sub/notes', token: 'glpat-x' }).media
  const file = { repoPath: 'group/sub/notes-media', path: 'a.png' }

  it('メディアリポは同じ namespace の `{project}-media`', () => {
    expect(media).toBeInstanceOf(GitLabMedia)
    expect(media.provider).toBe('gitlab')
    expect(media.repoPath).toBe('group/sub/notes-media')
  })

  it('全部の操作が unsupported、畳み込みは "unsupported"。fetch は呼ばない', async () => {
    const fetchFn = vi.fn()
    vi.stubGlobal('fetch', fetchFn)
    const unsupported = { kind: 'unsupported' }
    expect(await media.ensureRepo(file.repoPath)).toEqual(unsupported)
    expect(await media.exists(file)).toEqual(unsupported)
    expect(await media.upload(file, { fileName: 'a.png', data: new ArrayBuffer(1) })).toEqual(
      unsupported
    )
    expect(await media.remove(file, 'sha')).toEqual(unsupported)
    expect(await media.list(file.repoPath)).toEqual(unsupported)
    expect(await media.fetchFile(file)).toEqual(unsupported)
    expect(await media.collapseHistory(file.repoPath, { commitSha: 'c', treeSha: null })).toBe(
      'unsupported'
    )
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('URL は作らない（GitHub の形で黙って返さない）', () => {
    expect(() => media.buildUrl('a.png')).toThrow()
  })
})

describe('parseMediaUrl（URL の解析の入口。ホストで同期先を決める）', () => {
  it('GitHub の raw URL は github。ブランチは結果に持たない（#264）', () => {
    const url = buildRawMediaUrl('owner/repo-media', '20260101-abcdef12-a.png')
    expect(parseMediaUrl(url)).toEqual({
      provider: 'github',
      repoPath: 'owner/repo-media',
      path: '20260101-abcdef12-a.png',
    })
  })

  it('11a で認識する形式は GitHub だけ（GitLab の raw URL はまだメディアとみなさない）', () => {
    expect(MEDIA_URL_FORMATS.map((f) => f.provider)).toEqual(['github'])
    expect(parseMediaUrl('https://gitlab.com/group/notes-media/-/raw/main/a.png')).toBeNull()
    expect(parseMediaUrl('https://example.com/a.png')).toBeNull()
  })
})
