// @vitest-environment jsdom
/**
 * GitLab の Pull・まとめ取り（アーカイブ）・Push の最初のプロジェクトの読み取りの失敗を、偽の GitLab（`GitLabWire`）の
 * 上で画面に出る結果（文言キー・E コード）まで通す（#384 PR 12b・設計書 §3.4・§4.14 の直し 1）。
 *
 * - 404: GitLab は見えないプロジェクトにも 404 を返すので「見つからないか、アクセス権がない」
 * - 401: GitLab の 401 は認証の失敗だけ（トークンが無効か期限切れ）。E コードはその段階のまま
 *
 * GitHub の同じ場面は今までどおり（下の対照）。同期先の判定は本物を使う（PR 12a から GitLab も認識する）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../diagnostics/ref-verify', () => ({ recordRefVerification: vi.fn(async () => {}) }))
vi.mock('../diagnostics/record', () => ({ recordDiag: vi.fn() }))

import { FakeRemote } from './__tests__/fake-remote/fake-remote'
import { createGitLabWire } from './__tests__/fake-remote/gitlab-wire'
import { createGitHubWire } from './__tests__/fake-remote/github-wire'
import { pullArchive, pullFromGitHub, pushAllWithTreeAPI } from './github'
import type { Settings } from '../types'

const TOKEN = 'glpat-x'
const gitlabSettings = (gitlabToken = TOKEN) =>
  ({ repoName: 'https://gitlab.com/g/p', token: '', gitlabToken }) as Settings
const githubSettings = (token = TOKEN) => ({ repoName: 'owner/repo', token }) as Settings

function gitlab() {
  const fake = new FakeRemote({ now: () => 0, tokens: [TOKEN] })
  fake.seed([{ '.agasteer/notes/metadata.json': '{"version":1,"notes":{},"leaves":{}}' }])
  vi.stubGlobal('fetch', createGitLabWire({ remote: fake, project: 'g/p' }).fetch)
  return fake
}

function github() {
  const fake = new FakeRemote({ now: () => 0, tokens: [TOKEN] })
  fake.seed([{ '.agasteer/notes/metadata.json': '{"version":1,"notes":{},"leaves":{}}' }])
  vi.stubGlobal('fetch', createGitHubWire({ remote: fake, repo: 'owner/repo' }).fetch)
  return fake
}

const push = (settings: Settings) =>
  pushAllWithTreeAPI({ leaves: [], notes: [], settings, isArchiveLoaded: false })

afterEach(() => vi.unstubAllGlobals())

describe('GitLab: プロジェクトが無い（見えない）404', () => {
  it('Pull は repoNotFoundOrNoAccess / E-2001', async () => {
    gitlab().setRepoExists(false)
    expect(await pullFromGitHub(gitlabSettings())).toMatchObject({
      success: false,
      message: 'github.repoNotFoundOrNoAccess',
      errorCode: 'E-2001',
      httpStatus: 404,
    })
  })

  it('まとめ取り（アーカイブ）は repoNotFoundOrNoAccess / E-4002', async () => {
    gitlab().setRepoExists(false)
    expect(await pullArchive(gitlabSettings())).toMatchObject({
      success: false,
      message: 'github.repoNotFoundOrNoAccess',
      errorCode: 'E-4002',
      httpStatus: 404,
    })
  })

  it('Push はプロジェクトの読み取りの段階の E-1002 のまま repoNotFoundOrNoAccess', async () => {
    gitlab().setRepoExists(false)
    expect(await push(gitlabSettings())).toMatchObject({
      success: false,
      message: 'github.repoNotFoundOrNoAccess',
      errorCode: 'E-1002',
      httpStatus: 404,
    })
  })
})

describe('GitLab: トークンが無効か期限切れの 401', () => {
  it('Pull は invalidToken / E-2003（401 の専用のコード）', async () => {
    gitlab()
    expect(await pullFromGitHub(gitlabSettings('expired'))).toMatchObject({
      success: false,
      message: 'settings.gitlab.invalidToken',
      errorCode: 'E-2003',
      httpStatus: 401,
    })
  })

  it('まとめ取り（アーカイブ）は invalidToken / E-4004（401 の専用のコードが無いので失敗のコード）', async () => {
    gitlab()
    expect(await pullArchive(gitlabSettings('expired'))).toMatchObject({
      success: false,
      message: 'settings.gitlab.invalidToken',
      errorCode: 'E-4004',
      httpStatus: 401,
    })
  })

  it('Push はプロジェクトの読み取りの段階の E-1002 のまま invalidToken', async () => {
    gitlab()
    expect(await push(gitlabSettings('expired'))).toMatchObject({
      success: false,
      message: 'settings.gitlab.invalidToken',
      errorCode: 'E-1002',
      httpStatus: 401,
    })
  })

  it('Push のプロジェクトの 429 は今までどおり rateLimited / E-1001（文言を変えるのは 401・404 だけ）', async () => {
    gitlab().rateLimit('getRepo')
    expect(await push(gitlabSettings())).toMatchObject({
      success: false,
      message: 'github.rateLimited',
      errorCode: 'E-1001',
    })
  })
})

describe('GitHub の同じ場面は今までどおり（対照）', () => {
  it('Pull の 404 は repoNotFound / E-2001、401 は noPermission / E-2003', async () => {
    github().setRepoExists(false)
    expect(await pullFromGitHub(githubSettings())).toMatchObject({
      message: 'github.repoNotFound',
      errorCode: 'E-2001',
      httpStatus: 404,
    })
    github()
    expect(await pullFromGitHub(githubSettings('bad'))).toMatchObject({
      message: 'github.noPermission',
      errorCode: 'E-2003',
      httpStatus: 401,
    })
  })

  it('Push のリポジトリの 404・401 は repoFetchFailed / E-1002', async () => {
    github().setRepoExists(false)
    expect(await push(githubSettings())).toMatchObject({
      message: 'github.repoFetchFailed',
      errorCode: 'E-1002',
      httpStatus: 404,
    })
    github()
    expect(await push(githubSettings('bad'))).toMatchObject({
      message: 'github.repoFetchFailed',
      errorCode: 'E-1002',
      httpStatus: 401,
    })
  })
})
