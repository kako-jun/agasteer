// @vitest-environment jsdom
/**
 * 接続テストの結合（#380）。`getSyncTarget` を GitLab に差し替え、`GitLabRemote` の実物を偽の GitLab（`GitLabWire`）の
 * 上で動かして、画面に出る結果（文言キー・E コード）まで通す。同期先の判定は
 * GitLab を認識する版に差し替えたまま（PR 12a からは本物も認識する）（写像だけの固定は connection-test-scope.test.ts）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeRemote } from './__tests__/fake-remote/fake-remote'
import { createGitLabWire } from './__tests__/fake-remote/gitlab-wire'

const SECRET = 'glpat-SECRET-TOKEN-VALUE'
vi.mock('../sync/sync-target', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    getSyncTarget: (s: { gitlabToken?: string }) => ({
      provider: 'gitlab',
      host: 'gitlab.com',
      token: s.gitlabToken ?? '',
      repoName: 'g/p',
      key: null,
    }),
    validateSyncSettings: () => ({ valid: true }),
  }
})

import { testGitHubConnection } from './github'
import type { Settings } from '../types'

const settingsWith = (gitlabToken = SECRET) =>
  ({ repoName: 'https://gitlab.com/g/p', token: '', gitlabToken }) as Settings

function setup() {
  const fake = new FakeRemote({ now: () => 0, tokens: [SECRET] })
  const wire = createGitLabWire({ remote: fake, project: 'g/p' })
  vi.stubGlobal('fetch', wire.fetch)
  return { fake, wire }
}

afterEach(() => vi.unstubAllGlobals())

describe('testGitHubConnection × GitLabRemote（実物）', () => {
  it('権限不足の 403 は scopeMissing / E-3008（権限名を含まない）', async () => {
    const { fake } = setup()
    fake.seed([{ 'a.md': 'x' }])
    fake.failNext('getTree', 403, 'insufficient_granular_scope')
    const r = await testGitHubConnection(settingsWith())
    expect(r).toEqual({
      success: false,
      message: 'settings.gitlab.scopeMissing',
      errorCode: 'E-3008',
      httpStatus: 403,
    })
    expect(JSON.stringify(r)).not.toContain('Repository')
  })

  it('素の 403 は repoFetchFailed / E-3008', async () => {
    const { fake } = setup()
    fake.failNext('getRepo', 403, 'Forbidden')
    expect(await testGitHubConnection(settingsWith())).toMatchObject({
      message: 'github.repoFetchFailed',
      errorCode: 'E-3008',
      httpStatus: 403,
    })
  })

  it('プロジェクトが無ければ repoNotFound / E-3005', async () => {
    const { fake } = setup()
    fake.setRepoExists(false)
    expect(await testGitHubConnection(settingsWith())).toMatchObject({
      message: 'github.repoNotFound',
      errorCode: 'E-3005',
      httpStatus: 404,
    })
  })

  it('無効なトークンは invalidToken / E-3002', async () => {
    setup()
    expect(await testGitHubConnection(settingsWith('bad'))).toMatchObject({
      message: 'github.invalidToken',
      errorCode: 'E-3002',
    })
  })

  it('429 は rateLimited / E-3006 で、待ち時間は 60 秒', async () => {
    const { fake } = setup()
    fake.rateLimit('getRepo')
    expect(await testGitHubConnection(settingsWith())).toMatchObject({
      message: 'github.rateLimited',
      errorCode: 'E-3006',
      rateLimitInfo: { isRateLimited: true, remainingSeconds: 60 },
    })
  })

  it('空のリポジトリは成功', async () => {
    setup()
    expect(await testGitHubConnection(settingsWith())).toEqual({
      success: true,
      message: 'github.connectionOk',
    })
  })

  it('応答の本文が壊れていたら（malformed）、例外にせず networkError / E-3009', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not json', { status: 200 }))
    )
    expect(await testGitHubConnection(settingsWith())).toEqual({
      success: false,
      message: 'github.networkError',
      errorCode: 'E-3009',
    })
    error.mockRestore()
  })

  it('通信例外は networkError / E-3009', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      })
    )
    expect(await testGitHubConnection(settingsWith())).toMatchObject({
      message: 'github.networkError',
      errorCode: 'E-3009',
    })
    error.mockRestore()
  })
})
