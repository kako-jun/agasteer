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
import { PUSH_IN_FLIGHT_EXPIRY_MS } from '../sync/constants'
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
let staleCheckInFlight: { key: string; promise: Promise<StaleCheckResult> } | null = null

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
    if (staleCheckInFlight.key === key && !options?.signal) {
      // 同じ対象のチェックが実行中 → 同じ結果を共有する（再確認を二重に走らせない）
      return staleCheckInFlight.promise
    }
    // 別対象のチェックが実行中 → 終わってから自分のを実行する
    const chained = staleCheckInFlight.promise.then(
      () => executeStaleCheck(settingsValue, lastCommitSha, options),
      () => executeStaleCheck(settingsValue, lastCommitSha, options)
    )
    return chained
  }
  const promise = runStaleCheck(settingsValue, lastCommitSha, options)
  staleCheckInFlight = { key, promise }
  const clear = () => {
    if (staleCheckInFlight?.promise === promise) staleCheckInFlight = null
  }
  void promise.then(clear, clear)
  return promise
}

async function runStaleCheck(
  settingsValue: Settings,
  lastCommitSha: string | null,
  options?: ExecuteStaleCheckOptions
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
    const checkOptions: CheckStaleStatusOptions = {
      ...(ctx?.origin === 'push' && ctx.pushSha
        ? { lag: { pushSha: ctx.pushSha, pushParentSha: ctx.pushParentSha } }
        : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.onLagRecheck ? { onLagRecheck: options.onLagRecheck } : {}),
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
