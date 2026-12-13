// @vitest-environment jsdom
// jsdom が要る: pull-base が読み込む先の stores（core-state.svelte.ts）が、import の時点で localStorage を読む（#384 PR 12b で確かめた）
import { describe, expect, it } from 'vitest'
import { repoInfoPullFailure, type RepoInfoErrorCodes } from './pull-base'

const HOME: RepoInfoErrorCodes = {
  notFound: 'E-2001',
  rateLimited: 'E-2002',
  noPermission: 'E-2003',
  failed: 'E-2004',
}
const ARCHIVE: RepoInfoErrorCodes = { notFound: 'E-4002', rateLimited: 'E-4003', failed: 'E-4004' }
const rateLimitInfo = { isRateLimited: true, resetTime: new Date(0), remainingSeconds: 60 }

describe('repoInfoPullFailure', () => {
  it('404 は repoNotFound', () => {
    expect(repoInfoPullFailure({ kind: 'http', httpStatus: 404 }, HOME)).toStrictEqual({
      success: false,
      message: 'github.repoNotFound',
      errorCode: 'E-2001',
      httpStatus: 404,
    })
  })

  it('GitLab の 404 は repoNotFoundOrNoAccess（コードは同じ。#384 PR 12b）', () => {
    expect(repoInfoPullFailure({ kind: 'http', httpStatus: 404 }, ARCHIVE, 'gitlab')).toStrictEqual(
      {
        success: false,
        message: 'github.repoNotFoundOrNoAccess',
        errorCode: 'E-4002',
        httpStatus: 404,
      }
    )
    expect(repoInfoPullFailure({ kind: 'http', httpStatus: 404 }, HOME, 'github')).toMatchObject({
      message: 'github.repoNotFound',
    })
  })

  it('GitLab の 401 は invalidToken。コードは noPermission、無ければ failed のまま（§4.14 の直し 1）', () => {
    expect(repoInfoPullFailure({ kind: 'http', httpStatus: 401 }, HOME, 'gitlab')).toStrictEqual({
      success: false,
      message: 'settings.gitlab.invalidToken',
      errorCode: 'E-2003',
      httpStatus: 401,
    })
    expect(repoInfoPullFailure({ kind: 'http', httpStatus: 401 }, ARCHIVE, 'gitlab')).toStrictEqual(
      {
        success: false,
        message: 'settings.gitlab.invalidToken',
        errorCode: 'E-4004',
        httpStatus: 401,
      }
    )
  })

  it('GitHub の 401 は今までどおり（Home は noPermission、アーカイブは repoFetchFailed）', () => {
    expect(repoInfoPullFailure({ kind: 'http', httpStatus: 401 }, HOME, 'github')).toMatchObject({
      message: 'github.noPermission',
      errorCode: 'E-2003',
    })
    expect(repoInfoPullFailure({ kind: 'http', httpStatus: 401 }, ARCHIVE)).toMatchObject({
      message: 'github.repoFetchFailed',
      errorCode: 'E-4004',
    })
  })

  it('レート制限は rateLimited で、制限の情報を添える', () => {
    expect(
      repoInfoPullFailure({ kind: 'http', httpStatus: 403, rateLimitInfo }, HOME)
    ).toStrictEqual({
      success: false,
      message: 'github.rateLimited',
      errorCode: 'E-2002',
      httpStatus: 403,
      rateLimitInfo,
    })
  })

  it('401 は専用のコードがあれば noPermission、無ければ repoFetchFailed', () => {
    expect(repoInfoPullFailure({ kind: 'http', httpStatus: 401 }, HOME)).toMatchObject({
      message: 'github.noPermission',
      errorCode: 'E-2003',
    })
    expect(repoInfoPullFailure({ kind: 'http', httpStatus: 401 }, ARCHIVE)).toMatchObject({
      message: 'github.repoFetchFailed',
      errorCode: 'E-4004',
    })
  })

  it('それ以外は repoFetchFailed', () => {
    expect(repoInfoPullFailure({ kind: 'http', httpStatus: 500 }, ARCHIVE)).toStrictEqual({
      success: false,
      message: 'github.repoFetchFailed',
      errorCode: 'E-4004',
      httpStatus: 500,
    })
  })

  it('権限不足の 403（GitLab だけ）は failed のコードのまま scopeMissing', () => {
    expect(
      repoInfoPullFailure({ kind: 'http', httpStatus: 403, insufficientScope: true }, HOME)
    ).toStrictEqual({
      success: false,
      message: 'settings.gitlab.scopeMissing',
      errorCode: 'E-2004',
      httpStatus: 403,
    })
  })
})
