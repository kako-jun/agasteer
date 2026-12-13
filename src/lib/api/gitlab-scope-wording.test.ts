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

  /** 本文のあるリポ（metadata.json とリーフ 2 件、アーカイブにもリーフ 1 件） */
  function setupWithLeaves() {
    const fake = new FakeRemote({ now: () => 0, tokens: [TOKEN] })
    fake.seed([
      {
        '.agasteer/notes/metadata.json': '{"version":1,"notes":{},"leaves":{}}',
        '.agasteer/notes/Work/a.md': 'a\n',
        '.agasteer/notes/Work/b.md': 'b\n',
        '.agasteer/archive/metadata.json': '{"version":1,"notes":{},"leaves":{}}',
        '.agasteer/archive/Old/c.md': 'c\n',
      },
    ])
    vi.stubGlobal('fetch', createGitLabWire({ remote: fake, project: 'g/p' }).fetch)
    return fake
  }
  /** n 回目以降の getBlob を権限不足の 403 にする */
  function scopeFromNthBlob(fake: FakeRemote, nth: number) {
    let n = 0
    fake.onBefore('getBlob', () => {
      if (++n >= nth) fake.failNext('getBlob', 403, 'insufficient_granular_scope')
    })
  }

  it('Pull: ブランチの読み取りは E-2011 のまま scopeMissing', async () => {
    setup().failNext('getRef', 403, 'insufficient_granular_scope')
    expect(await pullFromGitHub(settings)).toMatchObject({
      success: false,
      message: 'settings.gitlab.scopeMissing',
      errorCode: 'E-2011',
      httpStatus: 403,
    })
  })

  it('Pull: metadata.json の blob の読み取りは E-2015 のまま scopeMissing', async () => {
    scopeFromNthBlob(setupWithLeaves(), 1)
    expect(await pullFromGitHub(settings)).toMatchObject({
      success: false,
      message: 'settings.gitlab.scopeMissing',
      errorCode: 'E-2015',
      httpStatus: 403,
    })
  })

  it('Pull: 本文の読み取りは E-2008 のまま scopeMissing（pullIncomplete にしない）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      scopeFromNthBlob(setupWithLeaves(), 2)
      expect(await pullFromGitHub(settings)).toMatchObject({
        success: false,
        message: 'settings.gitlab.scopeMissing',
        errorCode: 'E-2008',
        httpStatus: 403,
      })
    } finally {
      errSpy.mockRestore()
    }
  })

  it('Pull: 本文の素の 403 は今までどおり pullIncomplete（E-2008・HTTP ステータスなし）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const fake = setupWithLeaves()
      let n = 0
      fake.onBefore('getBlob', () => {
        if (++n >= 2) fake.failNext('getBlob', 403, 'Forbidden')
      })
      const r = await pullFromGitHub(settings)
      expect(r).toMatchObject({
        success: false,
        message: 'github.pullIncomplete',
        errorCode: 'E-2008',
      })
      expect(r.httpStatus).toBeUndefined()
    } finally {
      errSpy.mockRestore()
    }
  })

  it('アーカイブ: ツリーの読み取りは E-4006 のまま scopeMissing', async () => {
    setupWithLeaves().failNext('getTree', 403, 'insufficient_granular_scope')
    expect(await pullArchive(settings)).toMatchObject({
      success: false,
      message: 'settings.gitlab.scopeMissing',
      errorCode: 'E-4006',
      httpStatus: 403,
    })
  })

  it('アーカイブ: 本文の読み取りは E-4008 のまま scopeMissing', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // 1 件目は archive/metadata.json。2 件目からアーカイブの本文
      scopeFromNthBlob(setupWithLeaves(), 2)
      expect(await pullArchive(settings)).toMatchObject({
        success: false,
        message: 'settings.gitlab.scopeMissing',
        errorCode: 'E-4008',
        httpStatus: 403,
      })
    } finally {
      errSpy.mockRestore()
    }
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

describe('GitLab だけの失敗のトーストの文面（本物の ja.json・en.json）', () => {
  afterEach(async () => {
    const { setI18nProvider } = await import('../i18n/provider-name')
    setI18nProvider(null)
  })

  it.each(['ja', 'en'] as const)(
    '%s: 保護ブランチは (E-1016/403)、名前の重なりは (E-1017) で、{provider} などの差し込み記号が残らない',
    async (lang) => {
      const { get } = await import('svelte/store')
      const { _, initI18n } = await import('../i18n')
      const { setI18nProvider } = await import('../i18n/provider-name')
      await initI18n(lang)
      setI18nProvider('gitlab')
      const t = get(_)
      const cases = [
        translateGitHubMessage('github.protectedBranch', t, undefined, undefined, 'E-1016', 403),
        translateGitHubMessage('github.duplicatePath', t, undefined, undefined, 'E-1017'),
        translateGitHubMessage(
          'settings.gitlab.scopeMissing',
          t,
          undefined,
          undefined,
          'E-1002',
          403
        ),
      ]
      expect(cases[0].endsWith(' (E-1016/403)')).toBe(true)
      expect(cases[1].endsWith(' (E-1017)')).toBe(true)
      expect(cases[2].endsWith(' (E-1002/403)')).toBe(true)
      for (const msg of cases) {
        expect(msg).not.toMatch(/\{\w+\}/)
        // キーのまま出ていない（翻訳された）
        expect(msg.startsWith('github.')).toBe(false)
        expect(msg.startsWith('settings.')).toBe(false)
      }
    }
  )
})

describe('GitHub の 403 には権限不足の印を付けない（GitLab だけの印）', () => {
  const githubSettings = { repoName: 'https://github.com/o/r', token: 'ghp_x' } as Settings
  /** GitLab の権限不足と同じ本文の 403 を、どの GitHub の API にも返す */
  function stubGitHub403() {
    const body = JSON.stringify({
      error: 'insufficient_granular_scope',
      error_description: 'Access denied',
      message: 'insufficient_granular_scope',
    })
    const fn = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(body, { status: 403, headers: { 'Content-Type': 'application/json' } })
    )
    vi.stubGlobal('fetch', fn)
    return fn
  }

  it('Pull: 本文が insufficient_granular_scope でも scopeMissing にしない', async () => {
    const fn = stubGitHub403()
    const r = await pullFromGitHub(githubSettings)
    expect(r.success).toBe(false)
    expect(r.message).not.toBe('settings.gitlab.scopeMissing')
    expect(r.errorCode).toBe('E-2004')
    expect(fn.mock.calls.every((c) => String(c[0]).startsWith('https://api.github.com/'))).toBe(
      true
    )
  })

  it('stale 判定: 印（insufficientScope）は付かず、中止の文言も今までどおり', async () => {
    stubGitHub403()
    const head = await fetchRemoteHeadSha(githubSettings)
    expect(head).toMatchObject({ status: 'auth_error', httpStatus: 403 })
    expect(head).not.toHaveProperty('insufficientScope')
    expect(describeStaleCheckFailure(head, githubSettings).messageKey).not.toBe(
      'settings.gitlab.scopeMissing'
    )
  })
})
