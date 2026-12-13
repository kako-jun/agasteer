/**
 * 窓口 `createMediaRemote` の同期先の振り分け（#383 PR 11a）
 *
 * GitLab は `parseSyncUrl` が認識する PR 12 まで画面から到達しないので、`create-sync-remote.test.ts` と
 * 同じく `getSyncTarget` の結果を差し替えて、振り分けとメディアリポのパスの配線を固定する。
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
import { GithubMedia } from './github-media'
import { GitLabMedia } from './gitlab-media'

const settings = { repoName: 'u', token: 't' }

describe('createMediaRemote の振り分け', () => {
  it('設定の同期先が gitlab で引数なしなら GitLab 版。メディアリポは `{project}-media`', () => {
    target.value = { provider: 'gitlab', token: 'glpat-x', repoName: 'g/p' }
    const media = createMediaRemote(settings)
    expect(media).toBeInstanceOf(GitLabMedia)
    expect(media.repoPath).toBe('g/p-media')
  })

  it('設定の同期先が gitlab でも、引数が github（URL が GitHub）なら GitHub 版', () => {
    target.value = { provider: 'gitlab', token: 'glpat-x', repoName: 'g/p' }
    expect(createMediaRemote(settings, 'github')).toBeInstanceOf(GithubMedia)
  })

  it('同期先を認識できない（null）なら GitHub 版', () => {
    target.value = { provider: null, token: '', repoName: 'x' }
    const media = createMediaRemote(settings)
    expect(media).toBeInstanceOf(GithubMedia)
    expect(media.repoPath).toBe('x-media')
  })

  // 現挙動の固定（11b で見直す）: 引数の同期先と設定の同期先が食い違うとき、repoPath は
  // 引数の同期先のものでなく、設定のノートのリポ（getSyncTarget の repoName）から作る。
  // 11b では URL から読んだ repoPath を各操作に渡す前提なので、この値の扱いを決め直す
  it('食い違い（設定 gitlab・引数 github）の repoPath は設定のノートのリポから作る（11b で見直す）', () => {
    target.value = { provider: 'gitlab', token: 'glpat-x', repoName: 'g/p' }
    expect(createMediaRemote(settings, 'github').repoPath).toBe('g/p-media')
  })

  it('食い違い（設定 github・引数 gitlab）の repoPath も設定のノートのリポから作る（11b で見直す）', () => {
    target.value = { provider: 'github', token: 't', repoName: 'o/r' }
    const media = createMediaRemote(settings, 'gitlab')
    expect(media).toBeInstanceOf(GitLabMedia)
    expect(media.repoPath).toBe('o/r-media')
  })
})
