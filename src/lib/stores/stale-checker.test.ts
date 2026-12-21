import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PUSH_IN_FLIGHT_EXPIRY_MS, STALE_CHECK_TIMEOUT_MS } from '../sync/constants'
import type { Settings, StaleCheckResult } from '../types'

// stale-checker が参照するストアを ValueStore オブジェクトで置き換える
// （git.test.ts と同じ流儀。値の書き換わりを直接 assert できる）
const stores = vi.hoisted(() => {
  const createStore = <T>(value: T): { value: T } => ({ value })
  return {
    settings: createStore({ token: 'token', repoName: 'owner/repo', branch: 'main' }),
    isPulling: createStore(false),
    isPushing: createStore(false),
    isPushingBackground: createStore(false),
    isStale: createStore(false),
    isDirty: createStore(false),
    lastStaleCheckTime: createStore(0),
    lastKnownCommitSha: createStore<string | null>('local-sha'),
    githubConfigured: createStore(true),
  }
})

const mocks = vi.hoisted(() => ({
  checkStaleStatus: vi.fn(),
  getPushInFlightAt: vi.fn((): number | undefined => undefined),
  setPushInFlightAt: vi.fn(),
}))

vi.mock('./stores.svelte', () => stores)

vi.mock('../api/sync', () => ({
  checkStaleStatus: mocks.checkStaleStatus,
}))

vi.mock('../data/storage', () => ({
  getPushInFlightAt: mocks.getPushInFlightAt,
  setPushInFlightAt: mocks.setPushInFlightAt,
}))

const { tryRescueStalePush, applyStaleResult, shouldAutoPull, executeStaleCheck } =
  await import('./stale-checker.svelte')
const {
  markLastKnownFromPush,
  markLastKnownFromPull,
  markLastKnownFromRestore,
  resetLastKnownContext,
} = await import('../sync/last-known-origin')

const staleResult: Extract<StaleCheckResult, { status: 'stale' }> = {
  status: 'stale',
  remoteCommitSha: 'remote-sha',
  localCommitSha: 'local-sha',
}

const checkFailedResult: StaleCheckResult = {
  status: 'check_failed',
  reason: { status: 'network_error' },
}

beforeEach(() => {
  // 境界値テスト（EXPIRY-1 / EXPIRY / EXPIRY+1）で Date.now() の進みが
  // 判定をぶらさないよう時刻を凍結する
  vi.useFakeTimers()
  vi.clearAllMocks()
  // clearAllMocks は mockReturnValue を消さないため、既定値を明示的に再設定する
  mocks.getPushInFlightAt.mockReturnValue(undefined)
  stores.isStale.value = false
  stores.isDirty.value = false
  stores.lastKnownCommitSha.value = 'local-sha'
  shouldAutoPull.value = false
})

afterEach(() => {
  vi.useRealTimers()
})

describe('executeStaleCheck: 由来ゲート (#316)', () => {
  beforeEach(() => {
    resetLastKnownContext()
    mocks.checkStaleStatus.mockResolvedValue({ status: 'up_to_date' })
  })

  it('由来が Push 成功のときだけ lag 文脈（pushSha・親 SHA）を渡す', async () => {
    markLastKnownFromPush('local-sha', 'parent-sha')
    await executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    // onLagRecheck は再確認状態の記録・共有側への中継・破棄後の抑止を行う多重化
    // コールバックになる（#316 3巡目）。lag 文脈が渡ること自体は従来どおり固定する
    expect(mocks.checkStaleStatus).toHaveBeenCalledWith(stores.settings.value, 'local-sha', {
      lag: { pushSha: 'local-sha', pushParentSha: 'parent-sha' },
      onLagRecheck: expect.any(Function),
    })
  })

  it('由来が Pull のときは lag を渡さない', async () => {
    markLastKnownFromPull('local-sha')
    await executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    expect(mocks.checkStaleStatus).toHaveBeenCalledWith(
      stores.settings.value,
      'local-sha',
      undefined
    )
  })

  it('由来が復元（restore）のときは lag を渡さない', async () => {
    markLastKnownFromRestore('local-sha')
    await executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    expect(mocks.checkStaleStatus).toHaveBeenCalledWith(
      stores.settings.value,
      'local-sha',
      undefined
    )
  })

  it('記録後に別の SHA へ差し替わっていたら（SHA 不一致）lag を渡さない', async () => {
    markLastKnownFromPush('other-sha', 'parent-sha')
    await executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    expect(mocks.checkStaleStatus).toHaveBeenCalledWith(
      stores.settings.value,
      'local-sha',
      undefined
    )
  })

  it('signal はそのまま渡り、onLagRecheck は多重化されて元の呼び出しへ転送される', async () => {
    markLastKnownFromPush('local-sha', 'parent-sha')
    const controller = new AbortController()
    const onLagRecheck = vi.fn()
    await executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha', {
      signal: controller.signal,
      onLagRecheck,
    })
    expect(mocks.checkStaleStatus).toHaveBeenCalledWith(stores.settings.value, 'local-sha', {
      lag: { pushSha: 'local-sha', pushParentSha: 'parent-sha' },
      signal: controller.signal,
      onLagRecheck: expect.any(Function),
    })
    // 意図は弱めない: 多重化コールバックを呼べば元の onLagRecheck が 1 回だけ呼ばれる
    const passed = mocks.checkStaleStatus.mock.calls[0]?.[2] as
      | { onLagRecheck?: () => void }
      | undefined
    passed?.onLagRecheck?.()
    passed?.onLagRecheck?.()
    expect(onLagRecheck).toHaveBeenCalledTimes(1)
  })
})

describe('executeStaleCheck: in-flight 重複排除とリポ一致ガード (#316)', () => {
  function deferred<T>() {
    let resolve!: (v: T) => void
    const promise = new Promise<T>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }

  beforeEach(() => {
    resetLastKnownContext()
  })

  it('同じリポ・同じ SHA のチェックが実行中なら、同じ Promise を共有し二重に実行しない', async () => {
    const d = deferred<StaleCheckResult>()
    mocks.checkStaleStatus.mockReturnValue(d.promise)
    const p1 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    const p2 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    expect(p2).toBe(p1)
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
    d.resolve({ status: 'up_to_date' })
    await expect(p1).resolves.toEqual({ status: 'up_to_date' })
    // 終わった後の次のチェックは新しく実行される
    mocks.checkStaleStatus.mockResolvedValue({ status: 'up_to_date' })
    await executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(2)
  })

  it('別 SHA のチェックが実行中なら、終わってから自分のを実行する（並走しない）', async () => {
    const d = deferred<StaleCheckResult>()
    mocks.checkStaleStatus.mockReturnValueOnce(d.promise)
    mocks.checkStaleStatus.mockResolvedValue({ status: 'up_to_date' })
    const p1 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    const p2 = executeStaleCheck(stores.settings.value as unknown as Settings, 'other-sha')
    // 1 本目が終わるまでは 2 本目は始まらない
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
    d.resolve({ status: 'up_to_date' })
    await p1
    await expect(p2).resolves.toEqual({ status: 'up_to_date' })
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(2)
    expect(mocks.checkStaleStatus).toHaveBeenLastCalledWith(
      stores.settings.value,
      'other-sha',
      undefined
    )
  })

  it('同じ対象 + signal 付きのチェックが実行中なら共有し、自前チェックを二重に実行しない', async () => {
    const d = deferred<StaleCheckResult>()
    mocks.checkStaleStatus.mockReturnValue(d.promise)
    const controller = new AbortController()
    const p1 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    const p2 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha', {
      signal: controller.signal,
    })
    // 共有するので raw チェックは 1 回だけ。直列待ち＋全量再実行にはならない
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
    d.resolve({ status: 'up_to_date' })
    await expect(p1).resolves.toEqual({ status: 'up_to_date' })
    await expect(p2).resolves.toEqual({ status: 'up_to_date' })
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
  })

  it('同じ対象 + signal 付き共有でキャンセルしたら、共有を止めず離脱して check_failed を返し、共有元は完走する', async () => {
    const d = deferred<StaleCheckResult>()
    mocks.checkStaleStatus.mockReturnValue(d.promise)
    const controller = new AbortController()
    const p1 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    const p2 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha', {
      signal: controller.signal,
    })
    controller.abort()
    // 共有側は先行チェックの完了を待たずに check_failed で離脱する
    await expect(p2).resolves.toMatchObject({ status: 'check_failed' })
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
    // 共有元はキャンセルされず、結果が返る
    d.resolve({ status: 'stale', remoteCommitSha: 'remote-sha', localCommitSha: 'local-sha' })
    await expect(p1).resolves.toEqual({
      status: 'stale',
      remoteCommitSha: 'remote-sha',
      localCommitSha: 'local-sha',
    })
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
  })

  it('同じ対象 + 既に abort 済みの signal なら、共有を待たず即座に check_failed を返す', async () => {
    const d = deferred<StaleCheckResult>()
    mocks.checkStaleStatus.mockReturnValue(d.promise)
    const controller = new AbortController()
    controller.abort()
    const p1 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    await expect(
      executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha', {
        signal: controller.signal,
      })
    ).resolves.toMatchObject({ status: 'check_failed' })
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
    d.resolve({ status: 'up_to_date' })
    await expect(p1).resolves.toEqual({ status: 'up_to_date' })
  })

  it('先行チェックが応答しなければハング上限で check_failed になり、共有する後続も無期限に待たず、次回は回復する', async () => {
    // 初回 HEAD 取得が返らない（signal 無しで詰まる）状況を再現する
    mocks.checkStaleStatus.mockReturnValue(new Promise<StaleCheckResult>(() => {}))
    const controller = new AbortController()
    const p1 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    const p2 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha', {
      signal: controller.signal,
    })
    await vi.advanceTimersByTimeAsync(STALE_CHECK_TIMEOUT_MS)
    await expect(p1).resolves.toMatchObject({ status: 'check_failed' })
    await expect(p2).resolves.toMatchObject({ status: 'check_failed' })
    // 実行中スロットが空いているので、次のチェックは新しく実行される（詰まったままにならない）
    mocks.checkStaleStatus.mockResolvedValue({ status: 'up_to_date' })
    await expect(
      executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    ).resolves.toEqual({ status: 'up_to_date' })
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(2)
  })

  it('別 SHA の実行中チェックを signal 付きで待つ間にキャンセルしたら、自分のチェックを実行せず check_failed を返す', async () => {
    const d = deferred<StaleCheckResult>()
    mocks.checkStaleStatus.mockReturnValue(d.promise)
    const controller = new AbortController()
    const p1 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    const p2 = executeStaleCheck(stores.settings.value as unknown as Settings, 'other-sha', {
      signal: controller.signal,
    })
    controller.abort()
    await expect(p2).resolves.toMatchObject({ status: 'check_failed' })
    d.resolve({ status: 'up_to_date' })
    await expect(p1).resolves.toEqual({ status: 'up_to_date' })
    // 先行が終わっても、キャンセル済みの自分のチェックは実行されない
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
  })

  it('チェック中にリポが切り替わったら、旧リポ向けの結果は破棄して check_failed を返す', async () => {
    const d = deferred<StaleCheckResult>()
    mocks.checkStaleStatus.mockReturnValue(d.promise)
    const p = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    // チェックの応答待ちの間にリポを切り替える
    stores.settings.value = { token: 'token', repoName: 'owner/other-repo', branch: 'main' }
    d.resolve({ status: 'stale', remoteCommitSha: 'remote-sha', localCommitSha: 'local-sha' })
    const result = await p
    stores.settings.value = { token: 'token', repoName: 'owner/repo', branch: 'main' }
    expect(result.status).toBe('check_failed')
    // 新リポの状態には何も適用されていない（isStale は立たない）
    expect(stores.isStale.value).toBe(false)
  })
})

describe('executeStaleCheck: 3巡目 should — 破棄後の抑止と共有側への中継 (#316)', () => {
  function deferred<T>() {
    let resolve!: (v: T) => void
    const promise = new Promise<T>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }

  beforeEach(() => {
    resetLastKnownContext()
    markLastKnownFromPush('local-sha', 'parent-sha')
  })

  /** checkStaleStatus に渡った（多重化済み）onLagRecheck を取り出す */
  function capturedRecheck(): () => void {
    const opts = mocks.checkStaleStatus.mock.calls[0]?.[2] as
      | { onLagRecheck?: () => void }
      | undefined
    expect(opts?.onLagRecheck).toBeTypeOf('function')
    return opts!.onLagRecheck!
  }

  it('タイムアウトで破棄した後に裏側が遅れ候補になっても onLagRecheck は発火しない', async () => {
    const d = deferred<StaleCheckResult>()
    mocks.checkStaleStatus.mockReturnValue(d.promise)
    const onLagRecheck = vi.fn()
    const p = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha', {
      onLagRecheck,
    })
    const lateRecheck = capturedRecheck()
    // 上限を超える → wrapper は check_failed で終了させる（Push はここで終わる）
    await vi.advanceTimersByTimeAsync(STALE_CHECK_TIMEOUT_MS)
    await expect(p).resolves.toMatchObject({ status: 'check_failed' })
    // 裏側処理が遅れて HEAD を受け、遅れ候補として再確認に入ろうとする
    lateRecheck()
    expect(onLagRecheck).not.toHaveBeenCalled()
    // 裏側を片付ける（結果は捨てられたまま変わらない）
    d.resolve({ status: 'up_to_date' })
    await vi.advanceTimersByTimeAsync(0)
    expect(onLagRecheck).not.toHaveBeenCalled()
  })

  it('破棄前なら onLagRecheck は通常どおり発火する（抑止の対照）', async () => {
    const d = deferred<StaleCheckResult>()
    mocks.checkStaleStatus.mockReturnValue(d.promise)
    const onLagRecheck = vi.fn()
    const p = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha', {
      onLagRecheck,
    })
    capturedRecheck()()
    expect(onLagRecheck).toHaveBeenCalledTimes(1)
    d.resolve({ status: 'up_to_date' })
    await expect(p).resolves.toEqual({ status: 'up_to_date' })
  })

  it('共有経路: 先行チェックが再確認に入ったら、後から共有した手動 Push 側にも知らせる', async () => {
    const d = deferred<StaleCheckResult>()
    mocks.checkStaleStatus.mockReturnValue(d.promise)
    // 先行チェックは定期チェック由来（onLagRecheck なし）
    const p1 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    const controller = new AbortController()
    const sharerRecheck = vi.fn()
    const p2 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha', {
      signal: controller.signal,
      onLagRecheck: sharerRecheck,
    })
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
    expect(sharerRecheck).not.toHaveBeenCalled()
    // 先行チェックが遅れ候補になり再確認に入る → 共有側にも発火する
    capturedRecheck()()
    expect(sharerRecheck).toHaveBeenCalledTimes(1)
    d.resolve({ status: 'up_to_date' })
    await expect(p1).resolves.toEqual({ status: 'up_to_date' })
    await expect(p2).resolves.toEqual({ status: 'up_to_date' })
  })

  it('共有経路: 再確認が始まった後に共有した手動 Push 側へ即時に知らせ、そこからのキャンセルで離脱できる', async () => {
    const d = deferred<StaleCheckResult>()
    mocks.checkStaleStatus.mockReturnValue(d.promise)
    const p1 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    // 先行チェックが先に再確認に入る
    capturedRecheck()()
    const controller = new AbortController()
    const sharerRecheck = vi.fn()
    const p2 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha', {
      signal: controller.signal,
      onLagRecheck: sharerRecheck,
    })
    // 共有した時点で既に再確認中 → 即時に表示の機会が来る
    expect(sharerRecheck).toHaveBeenCalledTimes(1)
    // その表示のキャンセルで、共有元を止めずに手動 Push 側だけ離脱できる
    controller.abort()
    await expect(p2).resolves.toMatchObject({ status: 'check_failed' })
    d.resolve({ status: 'up_to_date' })
    await expect(p1).resolves.toEqual({ status: 'up_to_date' })
    expect(mocks.checkStaleStatus).toHaveBeenCalledTimes(1)
  })

  it('共有経路: 離脱した共有側には、その後の再確認開始を知らせない', async () => {
    const d = deferred<StaleCheckResult>()
    mocks.checkStaleStatus.mockReturnValue(d.promise)
    const p1 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha')
    const controller = new AbortController()
    const sharerRecheck = vi.fn()
    const p2 = executeStaleCheck(stores.settings.value as unknown as Settings, 'local-sha', {
      signal: controller.signal,
      onLagRecheck: sharerRecheck,
    })
    controller.abort()
    await expect(p2).resolves.toMatchObject({ status: 'check_failed' })
    capturedRecheck()()
    expect(sharerRecheck).not.toHaveBeenCalled()
    d.resolve({ status: 'up_to_date' })
    await expect(p1).resolves.toEqual({ status: 'up_to_date' })
  })
})

describe('tryRescueStalePush (#235)', () => {
  it('pushInFlightAt 未設定なら救済せず、フラグにも状態にも触らない', () => {
    stores.isStale.value = true
    stores.lastKnownCommitSha.value = null

    const rescued = tryRescueStalePush(staleResult, 'test')

    expect(rescued).toBe(false)
    expect(mocks.setPushInFlightAt).not.toHaveBeenCalled()
    expect(stores.lastKnownCommitSha.value).toBeNull()
    expect(stores.isStale.value).toBe(true)
  })

  it('期限内（EXPIRY-1ms 経過）なら救済: SHA をリモートに揃え、フラグを消費し、stale を解消する', () => {
    stores.isStale.value = true
    mocks.getPushInFlightAt.mockReturnValue(Date.now() - (PUSH_IN_FLIGHT_EXPIRY_MS - 1))

    const rescued = tryRescueStalePush(staleResult, 'test')

    expect(rescued).toBe(true)
    expect(stores.lastKnownCommitSha.value).toBe('remote-sha')
    expect(mocks.setPushInFlightAt).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(stores.isStale.value).toBe(false)
  })

  it('EXPIRY ちょうどの経過は期限切れ（strict <）: 救済せずフラグのクリアだけ行う', () => {
    stores.isStale.value = true
    mocks.getPushInFlightAt.mockReturnValue(Date.now() - PUSH_IN_FLIGHT_EXPIRY_MS)

    const rescued = tryRescueStalePush(staleResult, 'test')

    expect(rescued).toBe(false)
    expect(mocks.setPushInFlightAt).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(stores.lastKnownCommitSha.value).toBe('local-sha')
    expect(stores.isStale.value).toBe(true)
  })

  it('EXPIRY+1ms 経過も期限切れ: 救済せずフラグのクリアだけ行う', () => {
    stores.isStale.value = true
    mocks.getPushInFlightAt.mockReturnValue(Date.now() - (PUSH_IN_FLIGHT_EXPIRY_MS + 1))

    const rescued = tryRescueStalePush(staleResult, 'test')

    expect(rescued).toBe(false)
    expect(mocks.setPushInFlightAt).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(stores.lastKnownCommitSha.value).toBe('local-sha')
    expect(stores.isStale.value).toBe(true)
  })
})

describe('applyStaleResult: 一度も同期していない stale (#360 T38)', () => {
  const NEVER: StaleCheckResult = {
    status: 'stale',
    remoteCommitSha: 'remote-sha',
    localCommitSha: null,
  }

  it('クリーンなら自動 Pull を予約する', () => {
    stores.isDirty.value = false
    expect(applyStaleResult(NEVER, 'test')).toBe('stale-auto-pull')
    expect(shouldAutoPull.value).toBe(true)
  })

  it('変更があれば赤バッジ（stale-dirty）', () => {
    stores.isDirty.value = true
    expect(applyStaleResult(NEVER, 'test')).toBe('stale-dirty')
    expect(stores.isStale.value).toBe(true)
  })
})

describe('applyStaleResult（tryRescueStalePush 切り出し後の回帰確認 #235）', () => {
  it('stale + push-in-flight 期限内 → rescued', () => {
    mocks.getPushInFlightAt.mockReturnValue(Date.now() - 1000)

    const outcome = applyStaleResult(staleResult, 'test')

    expect(outcome).toBe('rescued')
    expect(stores.lastKnownCommitSha.value).toBe('remote-sha')
    expect(stores.isStale.value).toBe(false)
    expect(shouldAutoPull.value).toBe(false)
  })

  it('stale + フラグ期限切れ + dirty → stale-dirty（赤バッジ）', () => {
    stores.isDirty.value = true
    mocks.getPushInFlightAt.mockReturnValue(Date.now() - (PUSH_IN_FLIGHT_EXPIRY_MS + 1))

    const outcome = applyStaleResult(staleResult, 'test')

    expect(outcome).toBe('stale-dirty')
    expect(stores.isStale.value).toBe(true)
    expect(shouldAutoPull.value).toBe(false)
  })

  it('stale + フラグなし + クリーン → stale-auto-pull（自動 Pull 予約）', () => {
    stores.isDirty.value = false

    const outcome = applyStaleResult(staleResult, 'test')

    expect(outcome).toBe('stale-auto-pull')
    expect(shouldAutoPull.value).toBe(true)
    expect(stores.isStale.value).toBe(false)
  })

  it('up_to_date + フラグ残存 → フラグをクリアして up-to-date', () => {
    stores.isStale.value = true
    mocks.getPushInFlightAt.mockReturnValue(Date.now() - 1000)

    const outcome = applyStaleResult({ status: 'up_to_date' }, 'test')

    expect(outcome).toBe('up-to-date')
    expect(mocks.setPushInFlightAt).toHaveBeenCalledExactlyOnceWith(undefined)
    expect(stores.isStale.value).toBe(false)
  })

  it('check_failed → check-failed（フラグ・SHA・isStale すべて現状維持）', () => {
    stores.isStale.value = true
    mocks.getPushInFlightAt.mockReturnValue(Date.now() - 1000)

    const outcome = applyStaleResult(checkFailedResult, 'test')

    expect(outcome).toBe('check-failed')
    expect(mocks.setPushInFlightAt).not.toHaveBeenCalled()
    expect(stores.lastKnownCommitSha.value).toBe('local-sha')
    expect(stores.isStale.value).toBe(true)
    expect(shouldAutoPull.value).toBe(false)
  })
})
