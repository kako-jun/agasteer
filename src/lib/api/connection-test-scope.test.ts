// @vitest-environment jsdom
/**
 * 接続テストの失敗の出し分け（#380）。権限不足の 403（GitLab の `insufficient_granular_scope`）は、
 * 権限名を出さず固定文言（マニュアルへ誘導）にする。GitLab が画面から認識されるのは PR 12 なので、
 * `SyncRemote` の結果を差し替えて、上の層の写像だけを固定する。
 */
import { describe, expect, it, vi } from 'vitest'
import type { CheckConnectionResult } from './remote'

const result = vi.hoisted(() => ({ value: null as unknown as CheckConnectionResult }))
vi.mock('./remote', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, createSyncRemote: () => ({ checkConnection: async () => result.value }) }
})

import { testGitHubConnection } from './github'
import type { Settings } from '../types'

const settings = { repoName: 'o/r', token: 't' } as Settings

describe('testGitHubConnection: 失敗の写像', () => {
  it('権限不足の 403 は固定文言（権限名を出さない）', async () => {
    result.value = {
      kind: 'failed',
      stage: 'repo',
      failure: { kind: 'http', httpStatus: 403, insufficientScope: true },
    }
    expect(await testGitHubConnection(settings)).toEqual({
      success: false,
      message: 'settings.gitlab.scopeMissing',
      errorCode: 'E-3008',
      httpStatus: 403,
    })
  })

  it('印の無い 403 は今までどおり（repoFetchFailed）', async () => {
    result.value = {
      kind: 'failed',
      stage: 'repo',
      failure: { kind: 'http', httpStatus: 403 },
    }
    expect(await testGitHubConnection(settings)).toMatchObject({
      message: 'github.repoFetchFailed',
      errorCode: 'E-3008',
    })
  })

  it('認証の 401（stage user）は invalidToken・レート制限は rateLimited', async () => {
    result.value = {
      kind: 'failed',
      stage: 'user',
      failure: { kind: 'http', httpStatus: 401 },
    }
    expect(await testGitHubConnection(settings)).toMatchObject({
      message: 'github.invalidToken',
      errorCode: 'E-3002',
    })
    result.value = {
      kind: 'failed',
      stage: 'repo',
      failure: {
        kind: 'http',
        httpStatus: 429,
        rateLimitInfo: { isRateLimited: true, remainingSeconds: 60 },
      },
    }
    expect(await testGitHubConnection(settings)).toMatchObject({
      message: 'github.rateLimited',
      errorCode: 'E-3006',
    })
  })

  it.each([
    ['malformed', { kind: 'malformed', httpStatus: 200 }],
    ['truncated', { kind: 'truncated' }],
    ['treeMissing', { kind: 'treeMissing', httpStatus: 404 }],
  ] as const)(
    'http でない失敗（%s）が上に漏れても、例外にせず networkError / E-3009 に落ちる',
    async (_n, failure) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      for (const stage of ['user', 'repo'] as const) {
        result.value = { kind: 'failed', stage, failure }
        expect(await testGitHubConnection(settings)).toEqual({
          success: false,
          message: 'github.networkError',
          errorCode: 'E-3009',
        })
      }
      error.mockRestore()
    }
  )

  it('権限不足の印は、stage user では使わない（userFetchFailed のまま）', async () => {
    result.value = {
      kind: 'failed',
      stage: 'user',
      failure: { kind: 'http', httpStatus: 403, insufficientScope: true },
    }
    expect(await testGitHubConnection(settings)).toMatchObject({
      message: 'github.userFetchFailed',
      errorCode: 'E-3004',
    })
  })
})
