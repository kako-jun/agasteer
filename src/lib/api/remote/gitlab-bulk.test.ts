/**
 * 429 の 1 回の待ち（`RateLimitRetry`）と待ちの部品（#382）。待ちは差し替えた sleep・偽のタイマーで進める
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GITLAB_RATE_LIMIT_WAIT_MS, RateLimitRetry, defaultSleep, type Sleep } from './gitlab-bulk'
import type { ReadBlobResult } from './types'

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
