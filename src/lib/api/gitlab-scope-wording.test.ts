// @vitest-environment jsdom
/**
 * GitLab の権限不足の 403（`insufficient_granular_scope`）を、Pull・アーカイブ・stale 判定でも固定文言
 * （`settings.gitlab.scopeMissing`）にする（#384）。E コードは、その段階で普通の 403 が出すものと同じ
 * （§1.3「同じ段階で同じ E コード」。接続テストの E-3008 と同じ考え方）。Push は `push-gitlab.test.ts`。
 * GitLab の URL は PR 12 から認識されるので、同期先の判定は本物を使う。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeRemote } from './__tests__/fake-remote/fake-remote'
import { createGitLabWire } from './__tests__/fake-remote/gitlab-wire'
import { fetchRemoteHeadSha, pullArchive, pullFromGitHub } from './github'
import { translateGitHubMessage } from './sync-handlers'
import { describeStaleCheckFailure } from '../actions/stale-check-failure'
import type { Settings } from '../types'

const TOKEN = 'glpat-x'
const settings = { repoName: 'https://gitlab.com/g/p', token: '', gitlabToken: TOKEN } as Settings

function setup() {
  const fake = new FakeRemote({ now: () => 0, tokens: [TOKEN] })
  fake.seed([{ '.agasteer/notes/metadata.json': '{"version":1,"notes":{},"leaves":{}}' }])
  vi.stubGlobal('fetch', createGitLabWire({ remote: fake, project: 'g/p' }).fetch)
  return fake
}

afterEach(() => vi.unstubAllGlobals())

describe('権限不足の 403 の固定文言（GitLab）', () => {
  it('Pull: プロジェクトの読み取りは E-2004 のまま scopeMissing', async () => {
    setup().failNext('getRepo', 403, 'insufficient_granular_scope')
    expect(await pullFromGitHub(settings)).toMatchObject({
      success: false,
      message: 'settings.gitlab.scopeMissing',
      errorCode: 'E-2004',
      httpStatus: 403,
    })
  })

  it('Pull: ツリーの読み取りは E-2006 のまま scopeMissing', async () => {
    setup().failNext('getTree', 403, 'insufficient_granular_scope')
    expect(await pullFromGitHub(settings)).toMatchObject({
      success: false,
      message: 'settings.gitlab.scopeMissing',
      errorCode: 'E-2006',
      httpStatus: 403,
    })
  })

  it('アーカイブ: プロジェクトの読み取りは E-4004 のまま scopeMissing', async () => {
    setup().failNext('getRepo', 403, 'insufficient_granular_scope')
    expect(await pullArchive(settings)).toMatchObject({
      success: false,
      message: 'settings.gitlab.scopeMissing',
      errorCode: 'E-4004',
    })
  })

  it.each([
    ['getRepo', 'E-1002'],
    ['getRef', 'E-1005'],
  ] as const)('stale 判定（%s）: 中止の文言は %s のまま scopeMissing', async (op, code) => {
    setup().failNext(op, 403, 'insufficient_granular_scope')
    const head = await fetchRemoteHeadSha(settings)
    expect(head).toMatchObject({ status: 'auth_error', httpStatus: 403, insufficientScope: true })
    expect(describeStaleCheckFailure(head, settings)).toEqual({
      messageKey: 'settings.gitlab.scopeMissing',
      errorCode: code,
      httpStatus: 403,
    })
  })

  it('素の 403 は今までどおり（印なし・repoFetchFailed）', async () => {
    setup().failNext('getRepo', 403, 'Forbidden')
    const head = await fetchRemoteHeadSha(settings)
    expect(head).toEqual({ status: 'auth_error', httpStatus: 403, stage: 'repo' })
    expect(describeStaleCheckFailure(head, settings).messageKey).toBe('github.repoFetchFailed')
  })

  it('トーストの文言: settings.gitlab.* もキーのままにせず翻訳し、E コードを添える', () => {
    const t = (key: string) => `<${key}>`
    expect(
      translateGitHubMessage('settings.gitlab.scopeMissing', t, undefined, undefined, 'E-3008', 403)
    ).toBe('<settings.gitlab.scopeMissing> (E-3008/403)')
    // i18n キーでない文字列は今までどおりそのまま
    expect(translateGitHubMessage('settings.other', t)).toBe('settings.other')
  })
})
