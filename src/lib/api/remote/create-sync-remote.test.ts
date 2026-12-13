/**
 * `createSyncRemote` の同期先の振り分け（#380）。`getSyncTarget` の結果を差し替えて、振り分けの配線と、
 * GitLab の設定が空のときに作らないこと（#384）を固定する。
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
import { GitLabSettingsError } from './gitlab-remote'

describe('createSyncRemote', () => {
  it('GitLab と認識できたら GitLab 版、それ以外は GitHub 版', () => {
    target.value = { provider: 'gitlab', token: 'glpat-x', repoName: 'g/p' }
    expect(createSyncRemote({ repoName: 'u', token: 't' })).toBeInstanceOf(GitLabRemote)
    target.value = { provider: 'github', token: 't', repoName: 'o/r' }
    expect(createSyncRemote({ repoName: 'o/r', token: 't' })).toBeInstanceOf(GithubRemote)
    target.value = { provider: null, token: '', repoName: 'x' }
    expect(createSyncRemote({ repoName: 'x', token: 't' })).toBeInstanceOf(GithubRemote)
  })

  it('GitHub の窓口はトークンの有効期限を読む口を持たない（GitLab だけ。#384 PR 12b）', () => {
    target.value = { provider: 'github', token: 't', repoName: 'o/r' }
    expect(createSyncRemote({ repoName: 'o/r', token: 't' }).readTokenExpiry).toBeUndefined()
    target.value = { provider: null, token: '', repoName: 'x' }
    expect(createSyncRemote({ repoName: 'x', token: 't' }).readTokenExpiry).toBeUndefined()
    target.value = { provider: 'gitlab', token: 'glpat-x', repoName: 'g/p' }
    expect(createSyncRemote({ repoName: 'u', token: 't' }).readTokenExpiry).toBeTypeOf('function')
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

  it('GitLab と認識できても、トークンが空なら作らず（GitLabSettingsError）、通信しない', () => {
    const fn = vi.fn()
    vi.stubGlobal('fetch', fn)
    target.value = { provider: 'gitlab', token: '', repoName: 'g/p' }
    expect(() => createSyncRemote({ repoName: 'u', token: 't' })).toThrow(GitLabSettingsError)
    expect(fn).not.toHaveBeenCalled()
  })

  it('GitLab と認識できても、プロジェクトのパスが空なら作らず（GitLabSettingsError）、通信しない', () => {
    const fn = vi.fn()
    vi.stubGlobal('fetch', fn)
    target.value = { provider: 'gitlab', token: 'glpat-x', repoName: '' }
    expect(() => createSyncRemote({ repoName: 'u', token: 't' })).toThrow(GitLabSettingsError)
    expect(fn).not.toHaveBeenCalled()
  })

  it('GitHub は今までどおり、トークンが空でも作る（検査は呼び出し側の validateSyncSettings）', () => {
    target.value = { provider: 'github', token: '', repoName: 'o/r' }
    expect(createSyncRemote({ repoName: 'o/r', token: '' })).toBeInstanceOf(GithubRemote)
  })
})
