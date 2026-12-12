/**
 * `createSyncRemote` の同期先の振り分け（#380）。GitLab は `parseSyncUrl` が認識する PR 12 まで画面から
 * 到達しないので、ここでは `getSyncTarget` の結果を差し替えて、振り分けの配線だけを固定する。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const target = vi.hoisted(() => ({
  value: {
    provider: 'gitlab' as 'gitlab' | 'github' | null,
    token: 'glpat-x',
    repoName: 'g/p',
  },
}))
vi.mock('../../sync/sync-target', () => ({ getSyncTarget: () => target.value }))

import { createSyncRemote, GithubRemote, GitLabRemote } from '.'

describe('createSyncRemote', () => {
  it('GitLab と認識できたら GitLab 版、それ以外は GitHub 版', () => {
    target.value = { provider: 'gitlab', token: 'glpat-x', repoName: 'g/p' }
    expect(createSyncRemote({ repoName: 'u', token: 't' })).toBeInstanceOf(GitLabRemote)
    target.value = { provider: 'github', token: 't', repoName: 'o/r' }
    expect(createSyncRemote({ repoName: 'o/r', token: 't' })).toBeInstanceOf(GithubRemote)
    target.value = { provider: null, token: '', repoName: 'x' }
    expect(createSyncRemote({ repoName: 'x', token: 't' })).toBeInstanceOf(GithubRemote)
  })

  afterEach(() => vi.unstubAllGlobals())

  /** GitLab 版が最初のリクエストに載せる URL とトークン */
  async function firstRequest(settings: { repoName: string; token: string; gitlabToken?: string }) {
    const fn = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fn)
    await createSyncRemote(settings).getRepoInfo()
    const [url, init] = fn.mock.calls[0] as unknown as [string, RequestInit]
    return { url, headers: init.headers as Record<string, string> }
  }

  it('GitLab のトークン（getSyncTarget の token）が PRIVATE-TOKEN になり、GitHub のトークンは使わない', async () => {
    target.value = { provider: 'gitlab', token: 'glpat-x', repoName: 'g/p' }
    const r = await firstRequest({ repoName: 'u', token: 'ghp-github', gitlabToken: 'glpat-x' })
    expect(r.headers).toEqual({ 'PRIVATE-TOKEN': 'glpat-x' })
    expect(r.url).toBe('https://gitlab.com/api/v4/projects/g%2Fp')
  })

  it('GitLab と認識できても、トークンが空なら空のトークンのまま GitLab 版を作る（現挙動の固定）', async () => {
    target.value = { provider: 'gitlab', token: '', repoName: 'g/p' }
    expect(createSyncRemote({ repoName: 'u', token: 't' })).toBeInstanceOf(GitLabRemote)
    expect((await firstRequest({ repoName: 'u', token: 't' })).headers).toEqual({
      'PRIVATE-TOKEN': '',
    })
  })

  it('GitLab と認識できても、repoName が空なら空のプロジェクト ID のまま GitLab 版を作る（現挙動の固定）', async () => {
    target.value = { provider: 'gitlab', token: 'glpat-x', repoName: '' }
    expect(createSyncRemote({ repoName: 'u', token: 't' })).toBeInstanceOf(GitLabRemote)
    expect((await firstRequest({ repoName: 'u', token: 't' })).url).toBe(
      'https://gitlab.com/api/v4/projects/'
    )
  })
})
