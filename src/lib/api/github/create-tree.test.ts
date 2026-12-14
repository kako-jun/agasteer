import { afterEach, describe, expect, it, vi } from 'vitest'

const recordDiagMock = vi.hoisted(() => vi.fn())
vi.mock('../../diagnostics/record', () => ({ recordDiag: recordDiagMock }))

const { postTreeWithRetry } = await import('./create-tree')

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('postTreeWithRetry (#326)', () => {
  it('422 の応答本文が読めなくても例外にせず、unreadable として 1 回再送する', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failure = new Error('body stream error')
    const unreadable = { status: 422, ok: false, text: () => Promise.reject(failure) }
    const created = { status: 201, ok: true }
    const fetchMock = vi.fn().mockResolvedValueOnce(unreadable).mockResolvedValueOnce(created)
    vi.stubGlobal('fetch', fetchMock)

    const res = await postTreeWithRetry(
      { url: 'https://example.test/git/trees', init: { method: 'POST', headers: {}, body: '{}' } },
      Date.now()
    )

    expect(res).toBe(created)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledWith(
      'POST /git/trees returned 422 (failed to read body):',
      failure
    )
    expect(recordDiagMock).toHaveBeenCalledWith('tree-unprocessable', {
      reason: 'unreadable',
      retry: 'success',
      retryStatus: 201,
      retryReason: undefined,
    })
  })

  describe('送り直しの本文の切り替え（#426）', () => {
    const req = (body: string) => ({
      url: 'https://example.test/git/trees',
      init: { method: 'POST', headers: {}, body },
    })
    const unprocessable = () =>
      ({
        status: 422,
        ok: false,
        text: () => Promise.resolve('{"message":"GitRPC::BadObjectState"}'),
      }) as unknown as Response
    const created = { status: 201, ok: true } as unknown as Response

    it('retryRequest があれば、422 の送り直しはその本文で 1 回。診断に retryBody: full を残す', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      recordDiagMock.mockClear()
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(unprocessable())
        .mockResolvedValueOnce(created)
      vi.stubGlobal('fetch', fetchMock)
      const res = await postTreeWithRetry(req('diff'), Date.now(), req('full'))
      expect(res).toBe(created)
      expect(fetchMock.mock.calls.map((c) => c[1].body)).toEqual(['diff', 'full'])
      expect(recordDiagMock).toHaveBeenCalledWith('tree-unprocessable', {
        reason: 'git-rpc',
        retry: 'success',
        retryStatus: 201,
        retryReason: undefined,
        retryBody: 'full',
      })
    })

    it('全エントリでも 422 なら、その 422 を返す（呼び出し側は従来どおり E-1012）', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      recordDiagMock.mockClear()
      const second = unprocessable()
      const fetchMock = vi.fn().mockResolvedValueOnce(unprocessable()).mockResolvedValueOnce(second)
      vi.stubGlobal('fetch', fetchMock)
      const res = await postTreeWithRetry(req('diff'), Date.now(), req('full'))
      expect(res).toBe(second)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(recordDiagMock).toHaveBeenCalledWith('tree-unprocessable', {
        reason: 'git-rpc',
        retry: 'failed',
        retryStatus: 422,
        retryReason: 'git-rpc',
        retryBody: 'full',
      })
    })

    it('成功すれば 1 回だけ（送り直さない・診断を残さない）', async () => {
      recordDiagMock.mockClear()
      const fetchMock = vi.fn().mockResolvedValueOnce(created)
      vi.stubGlobal('fetch', fetchMock)
      expect(await postTreeWithRetry(req('diff'), Date.now(), req('full'))).toBe(created)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(recordDiagMock).not.toHaveBeenCalled()
    })

    it('タイムアウト後の 422 は送り直さない（retryBody は付けない）', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      recordDiagMock.mockClear()
      const fetchMock = vi.fn().mockResolvedValueOnce(unprocessable())
      vi.stubGlobal('fetch', fetchMock)
      await postTreeWithRetry(req('diff'), Date.now() - 10 * 60_000, req('full'))
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(recordDiagMock).toHaveBeenCalledWith('tree-unprocessable', {
        reason: 'git-rpc',
        retry: 'skipped',
      })
    })
  })
})
