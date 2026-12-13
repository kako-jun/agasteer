/**
 * メディアの操作の境界（#383 PR 11a・11b）。GitHub の通信そのものは `api/__tests__/media*.test.ts`（無変更）が固定する。
 * ここでは、窓口の振り分け・URL の組み立てと解析の入口・GitLab の窓口の形を固定する
 * （GitLab の通信は `gitlab-media.test.ts` と偽リモートの `media-parity.test.ts`）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeSettings } from '../github/__tests__/fetch-mock'
import { buildRawMediaUrl } from '../media/naming'
import { MEDIA_URL_FORMATS, parseMediaUrl } from '../media/media-url'
import { createMediaRemote } from './media-remote'
import { GithubMedia, GithubMediaFiles } from './github-media'
import { GitLabMedia, GitLabMediaFiles } from './gitlab-media'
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

  it('URL から読んだ同期先を渡すと、その同期先の版を作る（設定のリポを持たない窓口。§4.12 の (j)）', () => {
    expect(createMediaRemote(makeSettings(), 'github')).toBeInstanceOf(GithubMediaFiles)
    expect(createMediaRemote(makeSettings(), 'gitlab')).toBeInstanceOf(GitLabMediaFiles)
  })

  it('GitHub 版は容量を読まない（null・通信しない。E-1 の説明は GitLab だけ）', async () => {
    const fetchFn = vi.fn()
    vi.stubGlobal('fetch', fetchFn)
    expect(await createMediaRemote(makeSettings()).readRepositorySize()).toBeNull()
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('GitLab 版（SyncRemote.media）', () => {
  const media = new GitLabRemote({ projectPath: 'group/sub/notes', token: 'glpat-x' }).media

  it('メディアリポは同じ namespace の `{project}-media`、URL は GitLab の raw の形', () => {
    expect(media).toBeInstanceOf(GitLabMedia)
    expect(media.provider).toBe('gitlab')
    expect(media.repoPath).toBe('group/sub/notes-media')
    expect(media.buildUrl('a.png')).toBe(
      'https://gitlab.com/group/sub/notes-media/-/raw/main/a.png'
    )
  })

  it('畳み込みはいつも "unsupported"（E-1）。fetch は呼ばない', async () => {
    const fetchFn = vi.fn()
    vi.stubGlobal('fetch', fetchFn)
    expect(await media.collapseHistory(media.repoPath, { commitSha: 'c', treeSha: null })).toBe(
      'unsupported'
    )
    expect(fetchFn).not.toHaveBeenCalled()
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

  it('認識する形式は GitHub と GitLab（11b）。それ以外のホストはメディアとみなさない', () => {
    expect(MEDIA_URL_FORMATS.map((f) => f.provider)).toEqual(['github', 'gitlab'])
    expect(parseMediaUrl('https://gitlab.com/group/notes-media/-/raw/main/a.png')).toEqual({
      provider: 'gitlab',
      repoPath: 'group/notes-media',
      path: 'a.png',
    })
    expect(parseMediaUrl('https://example.com/a.png')).toBeNull()
  })
})
