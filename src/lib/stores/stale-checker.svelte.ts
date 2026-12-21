/**
 * Stale定期チェッカー
 *
 * リモートに新しい変更があるかを定期的にチェックし、
 * stale状態を検出したら:
 * - ローカルがクリーン（isDirty === false）→ 自動Pull実行
 * - ローカルがダーティ（isDirty === true）→ isStaleをtrueにする
 *
 * - 前回のチェックから設定した間隔（既定5分・1〜60分。設定画面で変更可）経過後にチェック
 * - アクティブタブ（visible）のときのみ
 * - Pull/Push中はスキップ
 * - サイレント実行（UIブロックなし、通知なし）
 */

import type { Settings } from '../types'
import type { StaleCheckResult } from '../api/sync'
import {
  settings,
  isPulling,
  isPushing,
  isPushingBackground,
  isStale,
  isDirty,
  lastStaleCheckTime,
  lastKnownCommitSha,
  githubConfigured,
} from './stores.svelte'
import { checkStaleStatus as checkStaleStatusRaw } from '../api/sync'
import type { CheckStaleStatusOptions } from '../api/sync'
import { getPushInFlightAt, setPushInFlightAt } from '../data/storage'
import { PUSH_IN_FLIGHT_EXPIRY_MS, STALE_CHECK_TIMEOUT_MS } from '../sync/constants'
import { getLastKnownContext, markLastKnownFromPush } from '../sync/last-known-origin'
import { remoteCheckIntervalMs } from '../sync/intervals'
import { getSyncTarget } from '../sync/sync-target'

/** executeStaleCheck の追加オプション（#316） */
export interface ExecuteStaleCheckOptions {
  /** 打ち切り。stale 判定と ref 追従遅れの再確認の全 fetch に貫通させる */
  signal?: AbortSignal
  /** 遅れ候補と判定し再確認に入る直前に 1 回だけ呼ばれる（手動 Push の進行表示用） */
  onLagRecheck?: () => void
}

/**
 * 実行中の stale チェック（#316 の重複排除）。
 * 再確認のポーリングは最大で総予算（40 秒）続くため、その間に定期チェックや
 * Pull/Push の preflight が重なると、同じ再確認が二重に走ってしまう。
 * 同じリポ・同じ保持 SHA に対するチェックが実行中なら、その Promise を共有する。
 * 別のリポ・別の SHA なら、実行中のものが終わってから自分のを実行する
 * （並走させない。終わった時点でリポが切り替わっていれば下のリポ一致ガードが効く）。
 */
/**
 * 実行中チェックの再確認（lag）状態（#316 3巡目）。
 * 先行チェックが再確認に入ったかどうかを保持し、後から共有した側へ中継する。
 * - started: 先行チェックが遅れ候補になり再確認に入った（後から共有した側へ即時発火する）
 * - discarded: ハング上限で破棄済み（裏側処理が遅れて候補になっても誰にも知らせない）
 * - listeners: 再確認開始を待つ共有側コールバック（発火したら外す）
 */
interface LagRelayState {
  started: boolean
  discarded: boolean
  listeners: Set<() => void>
}

let staleCheckInFlight: {
  key: string
  promise: Promise<StaleCheckResult>
  lag: LagRelayState
} | null = null

/**
 * 共有側の onLagRecheck を再確認状態へ登録する。既に再確認中なら即時に 1 回呼ぶ
 * （後から共有した手動 Push にも進行表示＋キャンセルの機会を与える）。
 * @returns 登録を外す関数（即時発火した場合は何もしない関数）
 */
function registerLagListener(lag: LagRelayState, onLagRecheck: () => void): () => void {
  if (lag.discarded) return () => {}
  if (lag.started) {
    onLagRecheck()
    return () => {}
  }
  lag.listeners.add(onLagRecheck)
  return () => {
    lag.listeners.delete(onLagRecheck)
  }
}

/** check_failed の結果オブジェクトを作る（共有・離脱・上限超過の各経路で使う） */
function staleCheckFailed(error: Error): StaleCheckResult {
  return { status: 'check_failed', reason: { status: 'network_error', error } }
}

/**
 * signal 付きの呼び出しが実行中チェックを共有する（#316 再レビュー）。
 *
 * signal があるからといって共有せず直列に自前チェックを走らせると、先行分の待ち
 * （最大約 40 秒）に加えて自前の再確認（最大約 40 秒）が二重にかかる。共有しつつ、
 * 共有側のキャンセルは「共有自体は止めず、離脱して check_failed を返す」形にする
 * （共有元の定期チェック等はそのまま完走する）。呼び出し側（手動 Push）は
 * check_failed を受けて安全に中止し、自分でキャンセルした場合は signal の
 * aborted を見て静かに終わる。
 */
function shareStaleCheckWithDetach(
  shared: Promise<StaleCheckResult>,
  signal: AbortSignal,
  lag?: LagRelayState,
  onLagRecheck?: () => void
): Promise<StaleCheckResult> {
  if (signal.aborted) {
    return Promise.resolve(
      staleCheckFailed(new Error('stale check share detached: already aborted (#316)'))
    )
  }
  // 共有側の再確認表示を先行チェックへ中継する（#316 3巡目 should 2）。
  // 先行が再確認中なら即時発火、まだなら開始時に発火する。離脱したら登録を外し、
  // 離脱後に表示だけが遅れて出ることも防ぐ
  const unregisterLag = lag && onLagRecheck ? registerLagListener(lag, onLagRecheck) : () => {}
  return new Promise<StaleCheckResult>((resolve, reject) => {
    const onAbort = () => {
      unregisterLag()
      resolve(staleCheckFailed(new Error('stale check share detached: aborted (#316)')))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    shared.then(
      (result) => {
        signal.removeEventListener('abort', onAbort)
        unregisterLag()
        resolve(result)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        unregisterLag()
        reject(error)
      }
    )
  })
}

/**
 * 別対象の実行中チェックの完了を待つ。signal が切れたら待機を離脱して false を返す
 * （自分のチェックも実行しない。手動 Push のキャンセルが先行チェックの完了待ちに
 * 吸われて効かなくなるのを防ぐ）。
 */
function waitForStaleCheckOrAbort(
  inFlight: Promise<StaleCheckResult>,
  signal?: AbortSignal
): Promise<boolean> {
  if (!signal) {
    return inFlight.then(
      () => true,
      () => true
    )
  }
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => resolve(false)
    signal.addEventListener('abort', onAbort, { once: true })
    const settled = () => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }
    void inFlight.then(settled, settled)
  })
}

/**
 * stale チェック 1 回にハング上限（STALE_CHECK_TIMEOUT_MS）を付ける（#316 再レビュー）。
 *
 * signal の無い初回 HEAD 取得が応答しないと実行中チェックが永遠に終わらず、
 * 共有・待機する後続も無期限に待ってしまう。上限を超えたら check_failed に倒して
 * 実行中スロットを空け、後続が回復できるようにする（裏で続く実処理の結果は捨てる。
 * runStaleCheck の finally による時刻更新だけは従来どおり走る）。
 */
function runStaleCheckWithTimeout(
  settingsValue: Settings,
  lastCommitSha: string | null,
  options: ExecuteStaleCheckOptions | undefined,
  lag: LagRelayState
): Promise<StaleCheckResult> {
  const run = runStaleCheck(settingsValue, lastCommitSha, options, lag)
  return new Promise<StaleCheckResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      // 破棄済みにする（#316 3巡目 should 1）。裏側処理は止められないため、結果を
      // 捨てるだけでは足りない: 初回 HEAD が上限超で返り遅れ候補になると、裏側の
      // resolveLag が onLagRecheck を呼び、終了済み Push の後に再確認トーストが
      // 復活してしまう。runStaleCheck が渡す多重化コールバックは discarded を見て
      // 呼び出し側・共有側のどちらへも知らせない
      lag.discarded = true
      lag.listeners.clear()
      resolve(
        staleCheckFailed(
          new Error(`stale check timed out after ${STALE_CHECK_TIMEOUT_MS}ms (#316)`)
        )
      )
    }, STALE_CHECK_TIMEOUT_MS)
    run.then(
      (result) => {
        clearTimeout(timer)
        resolve(result)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * staleチェックを実行し、時刻を更新する共通関数
 * 全ての呼び元（定期チェック、Pull/Push前）でこの関数を使用する
 */
export function executeStaleCheck(
  settingsValue: Settings,
  lastCommitSha: string | null,
  options?: ExecuteStaleCheckOptions
): Promise<StaleCheckResult> {
  const key = `${getSyncTarget(settingsValue).key}|${lastCommitSha ?? ''}`
  if (staleCheckInFlight) {
    if (staleCheckInFlight.key === key) {
      if (!options?.signal) {
        // 同じ対象のチェックが実行中 → 同じ結果を共有する（再確認を二重に走らせない）。
        // 再確認表示のコールバックがあれば、先行チェックの再確認状態へ中継登録する
        if (options?.onLagRecheck) {
          const lag = staleCheckInFlight.lag
          const unregister = registerLagListener(lag, options.onLagRecheck)
          void staleCheckInFlight.promise.then(unregister, unregister)
        }
        return staleCheckInFlight.promise
      }
      // 同じ対象 + signal 付き → 共有する。キャンセルは共有を止めず離脱する
      return shareStaleCheckWithDetach(
        staleCheckInFlight.promise,
        options.signal,
        staleCheckInFlight.lag,
        options.onLagRecheck
      )
    }
    // 別対象のチェックが実行中 → 終わってから自分のを実行する。
    // 待ちの上限は先行チェック自体のハング上限（STALE_CHECK_TIMEOUT_MS）で担保される
    const inFlight = staleCheckInFlight.promise
    if (options?.signal) {
      return waitForStaleCheckOrAbort(inFlight, options.signal).then((settled) =>
        settled
          ? executeStaleCheck(settingsValue, lastCommitSha, options)
          : staleCheckFailed(new Error('stale check wait detached: aborted (#316)'))
      )
    }
    const chained = inFlight.then(
      () => executeStaleCheck(settingsValue, lastCommitSha, options),
      () => executeStaleCheck(settingsValue, lastCommitSha, options)
    )
    return chained
  }
  const lag: LagRelayState = { started: false, discarded: false, listeners: new Set() }
  const promise = runStaleCheckWithTimeout(settingsValue, lastCommitSha, options, lag)
  staleCheckInFlight = { key, promise, lag }
  const clear = () => {
    if (staleCheckInFlight?.promise === promise) staleCheckInFlight = null
  }
  void promise.then(clear, clear)
  return promise
}

async function runStaleCheck(
  settingsValue: Settings,
  lastCommitSha: string | null,
  options: ExecuteStaleCheckOptions | undefined,
  lag: LagRelayState
): Promise<StaleCheckResult> {
  // リポ一致ガード（#316）: チェック中にリポが切り替わると、旧リポ向けの結果が
  // 新リポのグローバル状態（isStale・lastKnownCommitSha 等）に適用されうる。
  // git-orphan.ts の orphan 観測と同じ考え方で、開始時のリポと違っていたら
  // 結果を check_failed に倒し、呼び出し側に何も適用させない
  const repoKeyAtStart = getSyncTarget(settingsValue).key
  try {
    // #316: 由来が Push 成功のときだけ、ref 追従遅れの再確認の文脈を渡す。
    // Pull 由来・復元由来には救済を広げない（last-known-origin.ts 参照）
    const ctx = getLastKnownContext(lastCommitSha)
    const hasLag = ctx?.origin === 'push' && !!ctx.pushSha
    // lag 文脈があるときだけ onLagRecheck を多重化する（#316 3巡目）:
    // - 再確認開始を lag 状態に記録し、後から共有した側（listeners）へも中継する
    // - ハング上限で破棄済み（discarded）なら、裏側の遅れた発火を誰にも知らせない
    // - 開始通知は 1 回だけ（started で二重発火を防ぐ）
    // lag 文脈が無い経路では再確認自体が走らないため、従来どおり素通しする
    const multiplexedLagRecheck = hasLag
      ? () => {
          if (lag.discarded || lag.started) return
          lag.started = true
          const listeners = [...lag.listeners]
          lag.listeners.clear()
          try {
            options?.onLagRecheck?.()
          } finally {
            for (const listener of listeners) listener()
          }
        }
      : undefined
    const checkOptions: CheckStaleStatusOptions = {
      ...(hasLag && ctx?.pushSha
        ? { lag: { pushSha: ctx.pushSha, pushParentSha: ctx.pushParentSha } }
        : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(multiplexedLagRecheck
        ? { onLagRecheck: multiplexedLagRecheck }
        : options?.onLagRecheck
          ? { onLagRecheck: options.onLagRecheck }
          : {}),
    }
    const result = await checkStaleStatusRaw(
      settingsValue,
      lastCommitSha,
      Object.keys(checkOptions).length > 0 ? checkOptions : undefined
    )
    if (getSyncTarget(settings.value).key !== repoKeyAtStart) {
      console.warn('Stale check finished after repo switch; discarding result for the old repo')
      return {
        status: 'check_failed',
        reason: {
          status: 'network_error',
          error: new Error('stale check discarded: repo switched during check (#316)'),
        },
      }
    }
    return result
  } finally {
    // チェック時刻を更新（成功・失敗・エラーに関わらず必ず実行）
    lastStaleCheckTime.value = Date.now()
  }
}

// チェック間隔は設定値から読む（#346）。範囲・既定値は sync/constants.ts。
// 1秒ごとの判定のたびに読むので、設定を変えると次の判定から（再起動なしで）反映される

/**
 * staleチェック進捗（0〜1）
 * 前回チェックからの経過時間を表示
 * 0 = チェック直後、1 = 次のチェック直前
 */
let _staleCheckProgress = $state<number>(0)
export const staleCheckProgress = {
  get value() {
    return _staleCheckProgress
  },
  set value(v: number) {
    _staleCheckProgress = v
  },
}

/**
 * 自動Pullトリガー用ストア
 * stale検出かつローカルがクリーンなときにtrueになる
 * App.svelteで購読してPull処理を実行
 */
let _shouldAutoPull = $state<boolean>(false)
export const shouldAutoPull = {
  get value() {
    return _shouldAutoPull
  },
  set value(v: boolean) {
    _shouldAutoPull = v
  },
}

let progressIntervalId: ReturnType<typeof setInterval> | null = null
let isChecking = false

/**
 * staleチェック結果に対する共通の状態遷移
 * 周期チェッカーと `handleVisibilityChange`（長時間バックグラウンド復帰時）の両方から呼ばれる。
 * 両者で挙動を揃えるため、ロジックはこの関数に一本化すること（過去 #164 で非対称が問題化）。
 *
 * - stale + push-in-flight 期限内 → SHA のみ更新（Push 成功の救済）
 * - stale + クリーン → `shouldAutoPull = true`（自動Pull）
 * - stale + ダーティ → `isStale = true`（赤バッジ）
 * - up_to_date → `isStale = false`
 * - check_failed → 何もしない
 *
 * @returns 適用後の遷移種別。push-hang 復旧経路（#204/#205）など、後続処理で
 *   「救済済みか / dirty のまま stale バッジか / 自動 Pull か」を分岐したい呼び出し元向け。
 *   - `rescued`: stale + push-in-flight 期限内 → SHA だけ更新して救済済み
 *   - `stale-dirty`: stale + dirty → 赤バッジ（ユーザー判断待ち）
 *   - `stale-auto-pull`: stale + クリーン → 自動 Pull がスケジュール
 *   - `up-to-date`: 変化なし
 *   - `check-failed`: ネットワーク/認証エラー等で判定不能
 */
export type ApplyStaleResultOutcome =
  | 'rescued'
  | 'stale-dirty'
  | 'stale-auto-pull'
  | 'up-to-date'
  | 'check-failed'

/**
 * stale 検出時の push-in-flight 救済判定（#235）
 *
 * pushInFlightAt が期限内に残っている stale は「タイムアウトで応答を見送った
 * Push が実は成功していて、リモート HEAD は自分が送ったコミット」である
 * 可能性が高い。この場合は SHA のみリモートに揃えて stale を解消する
 * （スナップショットとダーティは変更しない = Push 後の追加編集を保護）。
 * フラグが期限切れならクリアだけして false を返す（通常の stale 処理へ）。
 *
 * `applyStaleResult()`（periodic / visibility / online の3経路）に加えて、
 * Push preflight（actions/git.ts）からも直接呼ぶ。preflight から
 * `applyStaleResult()` を丸ごと呼んではならない: stale + clean のとき
 * `shouldAutoPull` が立ち、Push 中に Pull が予約されてしまう。救済判定
 * だけをこの関数に切り出しているのはそのため。
 *
 * @returns true = 救済した（stale は誤検出。SHA 揃え済み・フラグ消費済み）
 */
export function tryRescueStalePush(
  result: Extract<StaleCheckResult, { status: 'stale' }>,
  logContext: string
): boolean {
  const pushInFlight = getPushInFlightAt()
  if (pushInFlight && Date.now() - pushInFlight < PUSH_IN_FLIGHT_EXPIRY_MS) {
    // Pushは成功していたとみなし、SHAのみ更新してstaleを回避
    // スナップショットとダーティは変更しない（push後の追加編集を保護）
    console.log(`${logContext}: push-in-flight detected, updating SHA only`)
    // #316: 救済で揃えた先は自分の Push のコミット。由来は Push 成功として保持する
    markLastKnownFromPush(result.remoteCommitSha, result.localCommitSha)
    lastKnownCommitSha.value = result.remoteCommitSha
    setPushInFlightAt(undefined)
    isStale.value = false
    return true
  }
  // フラグが期限切れの場合はクリア
  if (pushInFlight) {
    setPushInFlightAt(undefined)
  }
  return false
}

export function applyStaleResult(
  result: StaleCheckResult,
  logContext: string
): ApplyStaleResultOutcome {
  if (result.status === 'stale') {
    if (tryRescueStalePush(result, logContext)) {
      return 'rescued'
    }
    if (isDirty.value) {
      isStale.value = true
      return 'stale-dirty'
    }
    shouldAutoPull.value = true
    return 'stale-auto-pull'
  }
  if (result.status === 'up_to_date') {
    // PushがGitHubに届かなかった場合も安全にフラグをクリア
    if (getPushInFlightAt()) {
      setPushInFlightAt(undefined)
    }
    isStale.value = false
    return 'up-to-date'
  }
  // check_failed は現状維持
  return 'check-failed'
}

/**
 * 定期チェックを実行
 */
async function checkIfNeeded(): Promise<void> {
  try {
    const result = await executeStaleCheck(settings.value, lastKnownCommitSha.value)
    applyStaleResult(result, 'Periodic stale check')
  } catch {
    // ネットワークエラー等は無視（executeStaleCheck内で時刻は更新済み）
  }
}

/**
 * チェック実行の条件を満たしているか
 */
function canPerformCheck(): boolean {
  // GitHub未設定
  if (!githubConfigured.value) {
    return false
  }

  // タブが非アクティブ
  if (document.visibilityState !== 'visible') {
    return false
  }

  // Pull/Push中（#206: 背景 Push 中も走らせない）
  if (isPulling.value || isPushing.value || isPushingBackground.value) {
    return false
  }

  // まだ一度もチェックしていない（初回Pull前）
  if (lastStaleCheckTime.value === 0) {
    return false
  }

  return true
}

/**
 * 進捗バーを更新し、必要ならチェックを実行
 */
async function updateProgressAndCheck(): Promise<void> {
  // 条件が整っていなければバーを表示しない
  if (!canPerformCheck()) {
    staleCheckProgress.value = 0
    return
  }

  // チェック中は進捗更新をスキップ（再チェック防止）
  if (isChecking) {
    return
  }

  const lastCheck = lastStaleCheckTime.value
  const elapsed = Date.now() - lastCheck
  const progress = Math.min(elapsed / remoteCheckIntervalMs(settings.value), 1)
  staleCheckProgress.value = progress

  // 設定した間隔が経過したらチェックを実行
  if (progress >= 1) {
    isChecking = true
    try {
      await checkIfNeeded()
    } finally {
      isChecking = false
      // チェック完了後、即座にバーをリセット
      staleCheckProgress.value = 0
    }
  }
}

/**
 * 定期チェッカーを開始
 */
export function startStaleChecker(): void {
  if (progressIntervalId !== null) {
    return // 既に開始済み
  }

  // 進捗更新タイマー（1秒ごと）- チェックもここでトリガー
  progressIntervalId = setInterval(updateProgressAndCheck, 1000)
}

/**
 * 定期チェッカーを停止
 */
export function stopStaleChecker(): void {
  if (progressIntervalId !== null) {
    clearInterval(progressIntervalId)
    progressIntervalId = null
  }
  staleCheckProgress.value = 0
}
