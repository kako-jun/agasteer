/**
 * 429 の 1 回の待ち（`RateLimitRetry`）と待ちの部品（#382）。待ちは差し替えた sleep・偽のタイマーで進める
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import JSZip from 'jszip'
import { calculateGitBlobShaFromBytes } from '../github/sha'
import {
  GITLAB_RATE_LIMIT_WAIT_MS,
  RateLimitRetry,
  defaultSleep,
  fetchArchiveBlobs,
  openGitLabBlobBatch,
  type Sleep,
} from './gitlab-bulk'
import type { ReadBlobResult } from './types'

const diag = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock('../../diagnostics/record', () => ({ recordDiag: diag.fn }))

const OK: ReadBlobResult = { kind: 'ok', bytes: new Uint8Array([1]) }
const LIMITED: ReadBlobResult = {
  kind: 'failed',
  failure: {
    kind: 'http',
    httpStatus: 429,
    rateLimitInfo: { isRateLimited: true, remainingSeconds: 60 },
  },
}
const SERVER_ERROR: ReadBlobResult = { kind: 'failed', failure: { kind: 'http', httpStatus: 500 } }

/** 手で解く待ち。呼ばれた時間を記録する */
function manualSleep() {
  const calls: number[] = []
  let release!: () => void
  const sleep: Sleep = (ms) => {
    calls.push(ms)
    return new Promise<void>((r) => (release = r))
  }
  return { sleep, calls, release: () => release() }
}

/** 応答を順に返す取得。呼ばれた回数を数える */
function sequence(...results: ReadBlobResult[]) {
  let n = 0
  const fn = vi.fn(async () => results[Math.min(n++, results.length - 1)])
  return fn
}

const flush = () => new Promise((r) => setTimeout(r, 0))

afterEach(() => vi.useRealTimers())

describe('RateLimitRetry', () => {
  it('待ちの時間は 60 秒（名前つきの定数）', () => {
    expect(GITLAB_RATE_LIMIT_WAIT_MS).toBe(60_000)
  })

  it('429 でないものは待たずにそのまま返す（成功・500）', async () => {
    const s = manualSleep()
    const retry = new RateLimitRetry(s.sleep)
    expect(await retry.run(sequence(OK))).toBe(OK)
    expect(await retry.run(sequence(SERVER_ERROR))).toBe(SERVER_ERROR)
    expect(s.calls).toEqual([])
    expect(retry.used).toBe(false)
  })

  it('最初の 429: 60 秒待ってから 1 回だけ取り直す', async () => {
    const s = manualSleep()
    const retry = new RateLimitRetry(s.sleep)
    const fn = sequence(LIMITED, OK)
    const p = retry.run(fn)
    await flush()
    expect(s.calls).toEqual([60_000])
    expect(fn).toHaveBeenCalledTimes(1)
    s.release()
    expect(await p).toBe(OK)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('取り直しも 429 なら、そのままレート制限の失敗（3 回目は送らない）', async () => {
    const s = manualSleep()
    const retry = new RateLimitRetry(s.sleep)
    const fn = sequence(LIMITED, LIMITED, OK)
    const p = retry.run(fn)
    await flush()
    s.release()
    expect(await p).toBe(LIMITED)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('並列の 429 は 1 つの待ちを共有し、待っている間に始まる取得は待ちのあとに送る', async () => {
    const s = manualSleep()
    const retry = new RateLimitRetry(s.sleep)
    const a = sequence(LIMITED, OK)
    const b = sequence(LIMITED, OK)
    const pa = retry.run(a)
    const pb = retry.run(b)
    await flush()
    const c = sequence(OK)
    const pc = retry.run(c)
    await flush()
    expect(s.calls).toEqual([60_000])
    expect(c).not.toHaveBeenCalled()
    s.release()
    expect(await Promise.all([pa, pb, pc])).toEqual([OK, OK, OK])
    expect(c).toHaveBeenCalledTimes(1)
  })

  it('待ちが終わったあとに送った取得の 429 は、もう待たない（待ちは 1 回まで）', async () => {
    const s = manualSleep()
    const retry = new RateLimitRetry(s.sleep)
    const p1 = retry.run(sequence(LIMITED, OK))
    await flush()
    s.release()
    await p1
    const later = sequence(LIMITED, OK)
    expect(await retry.run(later)).toBe(LIMITED)
    expect(later).toHaveBeenCalledTimes(1)
    expect(s.calls).toEqual([60_000])
  })

  it('待ちが終わる前に送っていた取得の 429 は、待たずに 1 回だけ取り直す', async () => {
    const s = manualSleep()
    const retry = new RateLimitRetry(s.sleep)
    let resolveSlow!: (r: ReadBlobResult) => void
    let slowCalls = 0
    const slow = vi.fn(() => {
      slowCalls++
      return slowCalls === 1
        ? new Promise<ReadBlobResult>((r) => (resolveSlow = r))
        : Promise.resolve(OK)
    })
    const pSlow = retry.run(slow)
    const pFast = retry.run(sequence(LIMITED, OK))
    await flush()
    s.release()
    expect(await pFast).toBe(OK)
    // 待ちの前に送った取得の応答が、待ちのあとに 429 で返る
    resolveSlow(LIMITED)
    expect(await pSlow).toBe(OK)
    expect(slow).toHaveBeenCalledTimes(2)
    expect(s.calls).toEqual([60_000])
  })

  it('待っている間に打ち切られたら、打ち切りの例外を投げる', async () => {
    vi.useFakeTimers()
    const retry = new RateLimitRetry(defaultSleep)
    const ctrl = new AbortController()
    const fn = sequence(LIMITED, OK)
    const p = retry.run(fn, ctrl.signal)
    const caught = p.catch((e) => e)
    await vi.advanceTimersByTimeAsync(1_000)
    ctrl.abort()
    expect(await caught).toBeInstanceOf(Error)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('待っている間に入った別の呼び出しを打ち切ると、その呼び出しだけが reject し（取得は 0 回）、待ちを始めた呼び出しは続く', async () => {
    const s = manualSleep()
    const retry = new RateLimitRetry(s.sleep)
    const a = sequence(LIMITED, OK)
    const pa = retry.run(a, new AbortController().signal)
    await flush()
    const ctrlB = new AbortController()
    const b = sequence(OK)
    const caughtB = retry.run(b, ctrlB.signal).catch((e) => e)
    await flush()
    ctrlB.abort()
    expect(await caughtB).toBeInstanceOf(Error)
    expect(b).not.toHaveBeenCalled()
    s.release()
    expect(await pa).toBe(OK)
    expect(a).toHaveBeenCalledTimes(2)
    expect(s.calls).toEqual([60_000])
  })

  it('待ちを始めた呼び出しを打ち切っても、ほかの呼び出し（signal なし）は巻き添えにならず、60 秒後に取り直す', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const retry = new RateLimitRetry(defaultSleep)
    const ctrlA = new AbortController()
    const a = sequence(LIMITED, OK)
    const caughtA = retry.run(a, ctrlA.signal).catch((e) => e)
    const b = sequence(LIMITED, OK)
    let bDone = false
    const pb = retry.run(b).then((r) => {
      bDone = true
      return r
    })
    await vi.advanceTimersByTimeAsync(10_000)
    ctrlA.abort()
    expect(await caughtA).toBeInstanceOf(Error)
    expect(a).toHaveBeenCalledTimes(1)
    // 打ち切りは待ちが終わったことにならない: 打ち切りのあとに始まる取得も、60 秒まで送らない
    const c = sequence(OK)
    const pc = retry.run(c)
    await vi.advanceTimersByTimeAsync(49_999)
    expect(bDone).toBe(false)
    expect(b).toHaveBeenCalledTimes(1)
    expect(c).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await pb).toBe(OK)
    expect(await pc).toBe(OK)
    expect(b).toHaveBeenCalledTimes(2)
    expect(c).toHaveBeenCalledTimes(1)
  })

  it('取り直しの前に自分の signal が打ち切られていたら、取り直さずに投げる（待ちの前に送っていた取得）', async () => {
    const s = manualSleep()
    const retry = new RateLimitRetry(s.sleep)
    let resolveSlow!: (r: ReadBlobResult) => void
    let slowCalls = 0
    const slow = vi.fn(() =>
      ++slowCalls === 1
        ? new Promise<ReadBlobResult>((r) => (resolveSlow = r))
        : Promise.resolve(OK)
    )
    const ctrl = new AbortController()
    const pSlow = retry.run(slow, ctrl.signal).catch((e) => e)
    const pFast = retry.run(sequence(LIMITED, OK))
    await flush()
    s.release()
    expect(await pFast).toBe(OK)
    ctrl.abort()
    resolveSlow(LIMITED)
    expect(await pSlow).toBeInstanceOf(Error)
    expect(slow).toHaveBeenCalledTimes(1)
  })

  it('取得が例外を投げたら、そのまま伝える（待ちは使わない）', async () => {
    const s = manualSleep()
    const retry = new RateLimitRetry(s.sleep)
    const boom = new TypeError('Failed to fetch')
    await expect(
      retry.run(async () => {
        throw boom
      })
    ).rejects.toBe(boom)
    expect(retry.used).toBe(false)
    expect(s.calls).toEqual([])
  })

  it('待ちの時間を渡せば、その時間で待つ', async () => {
    const s = manualSleep()
    const retry = new RateLimitRetry(s.sleep, 1234)
    const p = retry.run(sequence(LIMITED, OK))
    await flush()
    expect(s.calls).toEqual([1234])
    s.release()
    expect(await p).toBe(OK)
  })
})

describe('fetchArchiveBlobs', () => {
  const client = { projectUrl: 'https://gitlab.com/api/v4/projects/g%2Fp', token: 't' }
  const request = {
    commitSha: 'c'.repeat(40),
    scope: 'notes' as const,
    files: [{ path: '.agasteer/notes/a.md', sha: 'a'.repeat(40) }],
  }

  /** `signal` に従う fetch（応答は来ない）。打ち切られたら AbortError で reject する */
  function hangingFetch() {
    return vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), {
            once: true,
          })
        })
    )
  }

  afterEach(() => vi.unstubAllGlobals())

  it('zip の取得中に打ち切られたら、空の Map（1 件ずつに落とす）でなく reject する', async () => {
    const fetchMock = hangingFetch()
    vi.stubGlobal('fetch', fetchMock)
    const ctrl = new AbortController()
    const p = fetchArchiveBlobs(client, request, { signal: ctrl.signal })
    const caught = p.then(
      (v) => ({ resolved: v }),
      (e) => ({ rejected: e })
    )
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    ctrl.abort()
    const out = await caught
    expect(out).toHaveProperty('rejected')
    expect((out as { rejected: unknown }).rejected).toBeInstanceOf(Error)
  })

  it('打ち切りでない通信の例外は、空の Map（全部 1 件ずつ）にする', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      })
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const out = await fetchArchiveBlobs(client, request, { signal: new AbortController().signal })
      expect(out.size).toBe(0)
    } finally {
      warn.mockRestore()
    }
  })

  it.each([
    [429, true],
    [403, false],
    [500, false],
  ])(
    'zip の応答が %i: 空の Map にし、警告に rate limited を付けるのは 429 のときだけ',
    async (status, limited) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('{"message":"x"}', { status }))
      )
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const out = await fetchArchiveBlobs(client, request)
        expect(out.size).toBe(0)
        expect(warn).toHaveBeenCalledTimes(1)
        const message = String(warn.mock.calls[0][0])
        expect(message).toContain(`status ${status}`)
        expect(message.includes('rate limited')).toBe(limited)
      } finally {
        warn.mockRestore()
      }
    }
  )
})

describe('fetchArchiveBlobs: 診断 archive-fetch（#423）', () => {
  const client = { projectUrl: 'https://gitlab.com/api/v4/projects/g%2Fp', token: 't' }
  const request = {
    commitSha: 'c'.repeat(40),
    scope: 'notes' as const,
    files: [{ path: '.agasteer/notes/a.md', sha: 'a'.repeat(40) }],
  }

  afterEach(() => {
    vi.unstubAllGlobals()
    diag.fn.mockClear()
  })

  it('応答が 429: http-failed・httpStatus・rateLimited・wanted を残す', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('x', { status: 429 }))
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await fetchArchiveBlobs(client, request)
    } finally {
      warn.mockRestore()
    }
    expect(diag.fn).toHaveBeenCalledWith('archive-fetch', {
      scope: 'notes',
      wanted: 1,
      result: 'http-failed',
      httpStatus: 429,
      rateLimited: true,
    })
  })

  it('zip として読めない: unreadable を残す', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not a zip', { status: 200 }))
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await fetchArchiveBlobs(client, request)
    } finally {
      warn.mockRestore()
    }
    expect(diag.fn).toHaveBeenCalledWith('archive-fetch', {
      scope: 'notes',
      wanted: 1,
      result: 'unreadable',
      httpStatus: 200,
    })
  })

  it('通信の例外: exception を残す', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      })
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await fetchArchiveBlobs(client, request)
    } finally {
      warn.mockRestore()
    }
    expect(diag.fn).toHaveBeenCalledWith('archive-fetch', {
      scope: 'notes',
      wanted: 1,
      result: 'exception',
    })
  })

  async function zipOf(files: Record<string, string>): Promise<Response> {
    const zip = new JSZip()
    for (const [path, text] of Object.entries(files)) zip.file(`repo-main/${path}`, text)
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    return new Response(bytes as BodyInit, { status: 200 })
  }
  const sha = (text: string) => calculateGitBlobShaFromBytes(new TextEncoder().encode(text))

  it('全件一致: ok・extracted と matched が wanted と同じ', async () => {
    const files = [
      { path: '.agasteer/notes/a.md', text: 'A' },
      { path: '.agasteer/notes/b.md', text: 'B' },
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => zipOf(Object.fromEntries(files.map((f) => [f.path, f.text]))))
    )
    const out = await fetchArchiveBlobs(client, {
      ...request,
      files: await Promise.all(files.map(async (f) => ({ path: f.path, sha: await sha(f.text) }))),
    })
    expect(out.size).toBe(2)
    expect(diag.fn).toHaveBeenCalledWith(
      'archive-fetch',
      expect.objectContaining({ result: 'ok', wanted: 2, extracted: 2, matched: 2 })
    )
  })

  it('同じ SHA のファイルは wanted を重複除外後の数にする', async () => {
    const same = await sha('S')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => zipOf({ '.agasteer/notes/a.md': 'S', '.agasteer/notes/b.md': 'S' }))
    )
    await fetchArchiveBlobs(client, {
      ...request,
      files: [
        { path: '.agasteer/notes/a.md', sha: same },
        { path: '.agasteer/notes/b.md', sha: same },
      ],
    })
    expect(diag.fn).toHaveBeenCalledWith(
      'archive-fetch',
      expect.objectContaining({ result: 'ok', wanted: 1, extracted: 2, matched: 1 })
    )
  })

  it('3 件のうち 1 件だけ一致: matched は 1', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        zipOf({
          '.agasteer/notes/a.md': 'A',
          '.agasteer/notes/b.md': 'changed',
          '.agasteer/notes/c.md': 'changed',
        })
      )
    )
    await fetchArchiveBlobs(client, {
      ...request,
      files: [
        { path: '.agasteer/notes/a.md', sha: await sha('A') },
        { path: '.agasteer/notes/b.md', sha: await sha('B') },
        { path: '.agasteer/notes/c.md', sha: await sha('C') },
      ],
    })
    expect(diag.fn).toHaveBeenCalledWith(
      'archive-fetch',
      expect.objectContaining({ result: 'ok', wanted: 3, extracted: 3, matched: 1 })
    )
  })

  it('欲しいファイルが zip に無い: ok・extracted 0・matched 0', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => zipOf({ '.agasteer/notes/other.md': 'x' }))
    )
    await fetchArchiveBlobs(client, request)
    expect(diag.fn).toHaveBeenCalledWith(
      'archive-fetch',
      expect.objectContaining({ result: 'ok', wanted: 1, extracted: 0, matched: 0 })
    )
  })

  it.each([403, 500])('応答が %i: http-failed・rateLimited は false', async (status) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('x', { status }))
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await fetchArchiveBlobs(client, request)
    } finally {
      warn.mockRestore()
    }
    expect(diag.fn).toHaveBeenCalledWith('archive-fetch', {
      scope: 'notes',
      wanted: 1,
      result: 'http-failed',
      httpStatus: status,
      rateLimited: false,
    })
  })

  it('展開できたが SHA が全件不一致: ok・extracted 1・matched 0 を残す', async () => {
    const zip = new JSZip()
    zip.file('repo-main/.agasteer/notes/a.md', 'hello')
    const bytes = await zip.generateAsync({ type: 'uint8array' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(bytes as BodyInit, { status: 200 }))
    )
    const out = await fetchArchiveBlobs(client, request)
    expect(out.size).toBe(0)
    expect(diag.fn).toHaveBeenCalledWith('archive-fetch', {
      scope: 'notes',
      wanted: 1,
      result: 'ok',
      httpStatus: 200,
      extracted: 1,
      matched: 0,
    })
  })
})

describe('openGitLabBlobBatch: 429 で待つか（waitOnRateLimit）', () => {
  const client = { projectUrl: 'https://gitlab.com/api/v4/projects/g%2Fp', token: 't' }
  const file = { path: '.agasteer/notes/a.md', sha: 'a'.repeat(40) }

  async function open(waitOnRateLimit: boolean | undefined) {
    const { sleep, calls, release } = manualSleep()
    const retry = new RateLimitRetry(sleep)
    const readOne = sequence(LIMITED, OK)
    const batch = await openGitLabBlobBatch({
      client,
      request: { commitSha: 'c'.repeat(40), scope: 'notes', files: [file], waitOnRateLimit },
      retry,
      readOne,
    })
    return { batch, retry, readOne, calls, release }
  }

  it('false（スナップショット）: 429 は待たずにそのまま返し、取り直さない', async () => {
    const env = await open(false)
    expect(await env.batch.readBytes(file)).toEqual(LIMITED)
    expect(env.readOne).toHaveBeenCalledTimes(1)
    expect(env.calls).toEqual([])
    expect(env.retry.used).toBe(false)
  })

  it('省略（Pull）: 60 秒待ってから 1 回だけ取り直す', async () => {
    const env = await open(undefined)
    const p = env.batch.readBytes(file)
    await flush()
    expect(env.calls).toEqual([GITLAB_RATE_LIMIT_WAIT_MS])
    env.release()
    expect(await p).toEqual(OK)
    expect(env.readOne).toHaveBeenCalledTimes(2)
  })
})

describe('defaultSleep', () => {
  it('偽のタイマーで進められる（60 秒の手前では終わらない）', async () => {
    vi.useFakeTimers()
    let done = false
    const p = defaultSleep(60_000).then(() => (done = true))
    await vi.advanceTimersByTimeAsync(59_999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await p
    expect(done).toBe(true)
  })

  it('打ち切り済みの signal は、すぐに reject する', async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    await expect(defaultSleep(60_000, ctrl.signal)).rejects.toBeDefined()
  })
})
