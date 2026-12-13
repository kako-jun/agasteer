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
import { GitLabRemote } from './remote/gitlab-remote'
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

  it('プロジェクトが無ければ repoNotFoundOrNoAccess / E-3005（GitLab は見えないプロジェクトも 404）', async () => {
    const { fake } = setup()
    fake.setRepoExists(false)
    expect(await testGitHubConnection(settingsWith())).toMatchObject({
      message: 'github.repoNotFoundOrNoAccess',
      errorCode: 'E-3005',
      httpStatus: 404,
    })
  })

  it('無効なトークンは GitLab の invalidToken（期限切れも添える）/ E-3002', async () => {
    setup()
    expect(await testGitHubConnection(settingsWith('bad'))).toMatchObject({
      message: 'settings.gitlab.invalidToken',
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

  // 表 A（§4.14 の直し 1 との整合）。プロジェクトが読めたあとのツリーの 404 はプロジェクトの有無を意味しないので、
  // 以前の文言のまま。GitLab の 401 は認証の失敗だけなので、ツリーの 401 は「無効か期限切れ」
  it('ツリーの 404 は repoNotFound / E-3005（プロジェクトは読めたので「見つからないか、アクセス権がない」にしない）', async () => {
    const { fake } = setup()
    fake.seed([{ 'a.md': 'x' }])
    fake.failNext('getTree', 404, '404 Tree Not Found')
    expect(await testGitHubConnection(settingsWith())).toEqual({
      success: false,
      message: 'github.repoNotFound',
      errorCode: 'E-3005',
      httpStatus: 404,
    })
  })

  it('ツリーの 401 は GitLab の invalidToken / E-3007（コードはツリーの段階のまま）', async () => {
    const { fake } = setup()
    fake.seed([{ 'a.md': 'x' }])
    fake.failNext('getTree', 401, '401 Unauthorized')
    expect(await testGitHubConnection(settingsWith())).toEqual({
      success: false,
      message: 'settings.gitlab.invalidToken',
      errorCode: 'E-3007',
      httpStatus: 401,
    })
  })

  it('ツリーの 429 も rateLimited / E-3006', async () => {
    const { fake } = setup()
    fake.seed([{ 'a.md': 'x' }])
    fake.rateLimit('getTree')
    expect(await testGitHubConnection(settingsWith())).toMatchObject({
      success: false,
      message: 'github.rateLimited',
      errorCode: 'E-3006',
      httpStatus: 429,
    })
  })

  it('空のリポジトリは成功', async () => {
    setup()
    expect(await testGitHubConnection(settingsWith())).toEqual({
      success: true,
      message: 'github.connectionOk',
    })
  })

  describe('トークンの有効期限（§1.9・§3.3。#384 PR 12b）', () => {
    const SELF = 'https://gitlab.com/api/v4/personal_access_tokens/self'
    /** 偽の GitLab の前に `/personal_access_tokens/self` の応答だけを差し込む */
    function withSelf(respond: () => Response) {
      const { wire } = setup()
      const selfCalls: Record<string, string>[] = []
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === SELF) {
          selfCalls.push({ ...(init?.headers as Record<string, string>) })
          return respond()
        }
        return wire.fetch(input, init)
      })
      return selfCalls
    }

    it('読めたら成功の結果に添える（PRIVATE-TOKEN だけを送る）', async () => {
      const selfCalls = withSelf(() => Response.json({ expires_at: '2027-03-01', active: true }))
      expect(await testGitHubConnection(settingsWith())).toEqual({
        success: true,
        message: 'github.connectionOk',
        tokenExpiresAt: '2027-03-01',
      })
      expect(selfCalls).toEqual([{ 'PRIVATE-TOKEN': SECRET }])
    })

    it.each([
      [
        '権限が無い 403',
        () => Response.json({ error: 'insufficient_granular_scope' }, { status: 403 }),
      ],
      ['期限なし（expires_at が null）', () => Response.json({ expires_at: null })],
      ['日付の形でない', () => Response.json({ expires_at: '2027-03-01T00:00:00Z' })],
      ['JSON でない', () => new Response('x', { status: 200 })],
    ])('%s なら添えない（接続テストは成功のまま）', async (_label, respond) => {
      withSelf(respond)
      expect(await testGitHubConnection(settingsWith())).toEqual({
        success: true,
        message: 'github.connectionOk',
      })
    })

    it.each([
      ['404', () => Response.json({ message: '404 Not Found' }, { status: 404 })],
      ['500', () => Response.json({ message: 'boom' }, { status: 500 })],
      ['429', () => Response.json({ message: 'Retry later' }, { status: 429 })],
      ['空のオブジェクト', () => Response.json({})],
      ['本文が null', () => Response.json(null)],
      ['数値', () => Response.json({ expires_at: 20270301 })],
      ['空文字', () => Response.json({ expires_at: '' })],
      ['月が 1 桁', () => Response.json({ expires_at: '2027-3-01' })],
      ['日が 3 桁', () => Response.json({ expires_at: '2027-03-011' })],
      ['前に空白', () => Response.json({ expires_at: ' 2027-03-01' })],
      ['月日が範囲外', () => Response.json({ expires_at: '2027-13-45' })],
    ])('期限の応答が %s なら添えない（成功のまま）', async (_label, respond) => {
      withSelf(respond)
      expect(await testGitHubConnection(settingsWith())).toEqual({
        success: true,
        message: 'github.connectionOk',
      })
    })

    it('過去の日付もそのまま添える（Date に変換しない。期限切れの判定はしない）', async () => {
      withSelf(() => Response.json({ expires_at: '2020-01-01' }))
      const r = await testGitHubConnection(settingsWith())
      expect(r).toEqual({
        success: true,
        message: 'github.connectionOk',
        tokenExpiresAt: '2020-01-01',
      })
      expect(typeof r.tokenExpiresAt).toBe('string')
    })

    it.each([
      ['通信の例外', new TypeError('Failed to fetch')],
      ['リダイレクトの拒否', new TypeError('fetch failed: unexpected redirect')],
    ])('期限の読み取りが %s でも成功のまま（E-3009 にしない・期限なし）', async (_label, error) => {
      withSelf(() => {
        throw error
      })
      const r = await testGitHubConnection(settingsWith())
      expect(r).toEqual({ success: true, message: 'github.connectionOk' })
      expect(r.errorCode).toBeUndefined()
      expect('tokenExpiresAt' in r).toBe(false)
    })

    describe('時間切れ（5 秒。§4.14 の直し 2）', () => {
      afterEach(() => vi.useRealTimers())

      /** 結果が決まったかを、時計を進めながら見る */
      async function settleAfter(p: Promise<unknown>, ms: number) {
        let settled = false
        void p.then(() => (settled = true))
        await vi.advanceTimersByTimeAsync(ms)
        return settled
      }

      it('応答が来なければ 5 秒で打ち切り、期限なしの成功にする（打ち切りの signal を渡す）', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        let signal: AbortSignal | undefined
        const { wire } = setup()
        vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input) !== SELF) return wire.fetch(input, init)
          signal = init?.signal ?? undefined
          return new Promise<Response>(() => {})
        })
        const p = testGitHubConnection(settingsWith())
        expect(await settleAfter(p, 4999)).toBe(false)
        expect(signal?.aborted).toBe(false)
        expect(await settleAfter(p, 1)).toBe(true)
        expect(signal?.aborted).toBe(true)
        expect(await p).toEqual({ success: true, message: 'github.connectionOk' })
      })

      it('ヘッダのあと本文が止まっても、5 秒で打ち切る', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        withSelf(() => new Response(new ReadableStream({ start() {} }), { status: 200 }))
        const p = testGitHubConnection(settingsWith())
        expect(await settleAfter(p, 5000)).toBe(true)
        expect(await p).toEqual({ success: true, message: 'github.connectionOk' })
      })

      it('時間内に読めたら添え、タイマーを残さない', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        withSelf(() => Response.json({ expires_at: '2027-03-01' }))
        const p = testGitHubConnection(settingsWith())
        await vi.advanceTimersByTimeAsync(0)
        expect(await p).toMatchObject({ tokenExpiresAt: '2027-03-01' })
        expect(vi.getTimerCount()).toBe(0)
      })
    })

    it('呼び出し側の signal が打ち切られたら null（読み取りに渡す signal も打ち切られる）', async () => {
      let signal: AbortSignal | undefined
      vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal ?? undefined
        return new Promise<Response>(() => {})
      })
      const controller = new AbortController()
      const p = new GitLabRemote({ projectPath: 'g/p', token: SECRET }).readTokenExpiry({
        signal: controller.signal,
      })
      controller.abort()
      expect(await p).toBeNull()
      expect(signal?.aborted).toBe(true)
    })

    it('呼び出し側の signal が先に打ち切られていたら、送らずに null', async () => {
      const fn = vi.fn()
      vi.stubGlobal('fetch', fn)
      const controller = new AbortController()
      controller.abort()
      const remote = new GitLabRemote({ projectPath: 'g/p', token: SECRET })
      expect(await remote.readTokenExpiry({ signal: controller.signal })).toBeNull()
      expect(fn).not.toHaveBeenCalled()
    })

    it.each([
      ['2027-01-01', '2027-01-01'],
      ['2027-12-31', '2027-12-31'],
      ['2027-02-31', '2027-02-31'],
      ['2027-00-10', null],
      ['2027-01-00', null],
      ['2027-01-32', null],
      ['2027-13-01', null],
    ])('期限の形の範囲（月 01〜12・日 01〜31）: %s → %s', async (value, expected) => {
      vi.stubGlobal('fetch', async () => Response.json({ expires_at: value }))
      const remote = new GitLabRemote({ projectPath: 'g/p', token: SECRET })
      expect(await remote.readTokenExpiry()).toBe(expected)
    })

    it.each([
      ['空のリポジトリ', false, ['project', 'self']],
      ['中身のあるリポジトリ', true, ['project', 'tree', 'self']],
    ])(
      '%s: プロジェクト（→ ツリー）→ self の順で、self はちょうど 1 回',
      async (_l, seeded, order) => {
        const { fake, wire } = setup()
        if (seeded) fake.seed([{ 'a.md': 'x' }])
        const seen: string[] = []
        vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input)
          if (url === SELF) {
            seen.push('self')
            return Response.json({ expires_at: '2027-03-01' })
          }
          seen.push(url.includes('/repository/tree') ? 'tree' : 'project')
          return wire.fetch(input, init)
        })
        expect(await testGitHubConnection(settingsWith())).toMatchObject({
          success: true,
          tokenExpiresAt: '2027-03-01',
        })
        expect(seen).toEqual(order)
      }
    )

    it('接続テストが失敗したら読まない', async () => {
      const selfCalls = withSelf(() => Response.json({ expires_at: '2027-03-01' }))
      expect(await testGitHubConnection(settingsWith('bad'))).toMatchObject({ success: false })
      expect(selfCalls).toEqual([])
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
