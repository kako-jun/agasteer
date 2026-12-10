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
})
