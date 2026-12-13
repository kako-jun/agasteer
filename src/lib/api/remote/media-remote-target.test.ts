/**
 * 窓口 `createMediaRemote` の同期先の振り分け（#383 PR 11a・11b）
 *
 * `create-sync-remote.test.ts` と同じく `getSyncTarget` の結果を差し替えて、振り分けとメディアリポのパス・
 * トークンの配線を固定する（URL の解析とは切り離して、窓口の振り分けだけを見る）。
 */
import { describe, expect, it, vi } from 'vitest'

const target = vi.hoisted(() => ({
  value: {
    provider: 'gitlab' as 'gitlab' | 'github' | null,
    token: 'glpat-x',
    repoName: 'g/p',
  },
}))
vi.mock('../../sync/sync-target', () => ({ getSyncTarget: () => target.value }))

import { createMediaRemote } from './media-remote'
import { GithubMedia, GithubMediaFiles } from './github-media'
import { GitLabMedia, GitLabMediaFiles } from './gitlab-media'

const settings = { repoName: 'u', token: 't', gitlabToken: 'glpat-s' }

describe('createMediaRemote の振り分け', () => {
  it('設定の同期先が gitlab で引数なしなら GitLab 版。メディアリポは `{project}-media`', () => {
    target.value = { provider: 'gitlab', token: 'glpat-x', repoName: 'g/p' }
    const media = createMediaRemote(settings)
    expect(media).toBeInstanceOf(GitLabMedia)
    expect(media.repoPath).toBe('g/p-media')
  })

  it('設定の同期先が gitlab でも、引数が github（URL が GitHub）なら GitHub 版（設定のリポを持たない窓口）', () => {
    target.value = { provider: 'gitlab', token: 'glpat-x', repoName: 'g/p' }
    const media = createMediaRemote(settings, 'github')
    expect(media).toBeInstanceOf(GithubMediaFiles)
    expect(media).not.toBeInstanceOf(GithubMedia)
  })

  it('同期先を認識できない（null）なら GitHub 版', () => {
    target.value = { provider: null, token: '', repoName: 'x' }
    const media = createMediaRemote(settings)
    expect(media).toBeInstanceOf(GithubMedia)
    expect(media.repoPath).toBe('x-media')
  })

  // §4.12 の (j): 引数で同期先を渡した窓口（URL から始まる操作用）は、設定のリポ（repoPath・buildUrl）を
  // 持たない。11a では設定のノートのリポから作った repoPath を持ち、URL のリポと別物になりえた
  it('食い違い（設定 gitlab・引数 github）の窓口は repoPath・buildUrl を持たない', () => {
    target.value = { provider: 'gitlab', token: 'glpat-x', repoName: 'g/p' }
    const media = createMediaRemote(settings, 'github')
    expect('repoPath' in media).toBe(false)
    expect('buildUrl' in media).toBe(false)
  })

  it('食い違い（設定 github・引数 gitlab）の窓口も repoPath を持たず、GitLab のトークンは settings.gitlabToken（§4.12 の (e)）', async () => {
    target.value = { provider: 'github', token: 't', repoName: 'o/r' }
    const media = createMediaRemote(settings, 'gitlab')
    expect(media).toBeInstanceOf(GitLabMediaFiles)
    expect(media).not.toBeInstanceOf(GitLabMedia)
    expect('repoPath' in media).toBe(false)
    const fetchFn = vi.fn(async () => new Response('{}', { status: 404 }))
    vi.stubGlobal('fetch', fetchFn)
    try {
      await media.fetchFile({ repoPath: 'g/p-media', path: 'a.png' })
    } finally {
      vi.unstubAllGlobals()
    }
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://gitlab.com/api/v4/projects/g%2Fp-media')
    expect((init.headers as Record<string, string>)['PRIVATE-TOKEN']).toBe('glpat-s')
  })

  it('設定の同期先が gitlab で引数なしなら、トークンは getSyncTarget の token（settings.gitlabToken ではない）', async () => {
    target.value = { provider: 'gitlab', token: 'glpat-x', repoName: 'g/p' }
    const media = createMediaRemote(settings)
    expect(media.buildUrl('a.png')).toBe('https://gitlab.com/g/p-media/-/raw/main/a.png')
    const fetchFn = vi.fn(async () => new Response('{}', { status: 404 }))
    vi.stubGlobal('fetch', fetchFn)
    try {
      await media.fetchFile({ repoPath: media.repoPath, path: 'a.png' })
    } finally {
      vi.unstubAllGlobals()
    }
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://gitlab.com/api/v4/projects/g%2Fp-media')
    expect((init.headers as Record<string, string>)['PRIVATE-TOKEN']).toBe('glpat-x')
  })
})
