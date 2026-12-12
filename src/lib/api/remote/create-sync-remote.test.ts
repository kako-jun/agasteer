/**
 * `createSyncRemote` の同期先の振り分け（#380）。GitLab は `parseSyncUrl` が認識する PR 12 まで画面から
 * 到達しないので、ここでは `getSyncTarget` の結果を差し替えて、振り分けの配線だけを固定する。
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
})
