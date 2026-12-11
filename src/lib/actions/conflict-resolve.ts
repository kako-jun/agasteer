/**
 * 競合の全経路（stale-push / pull-dirty / startup-dirty / push-hang）の共通入口（#321）
 *
 * 3方向比較（conflict-merge.ts）を行い、安全にマージできるなら、削除を含んでいても聞かずに反映して
 * トーストで知らせる。競合・判定不能のときだけダイアログ（conflict-dialog.ts）で選んでもらう。
 * 経路ごとの続き（再 Push / Pull 完了 / やり直し）は呼び出し側が結果を見て決める。
 */

import type { Settings, StaleCheckResult } from '../types'
import { get } from 'svelte/store'
import { _ } from '../i18n'
import { showPullToast } from '../ui'
import { executeStaleCheck, lastKnownCommitSha } from '../stores'
import { MERGE_MAX_AUTO_ATTEMPTS } from '../sync/constants'
import { recordDiag } from '../diagnostics/record'
import { showConflictDialog, type ConflictDialogKind } from './conflict-dialog'
import { analyzeConflictMerge, applyConflictMerge, type MergeAnalysis } from './conflict-merge'

/**
 * 競合の解決の結果。経路ごとの続き（再 Push / Pull 完了 など）は呼び出し側が決める。
 * - `merged`: 自動マージを反映した（ローカルの変更はリモートに対する dirty として残る）
 * - `mergeFailed`: 反映前のリモート確認か保存に失敗した（ストア・SHA は進めていない）
 * - `pull` / `push` / `cancel`: ダイアログの選択（cancel は null＝モーダル外クリックも含む）
 */
export type ConflictResolution = 'merged' | 'mergeFailed' | 'pull' | 'push' | 'cancel'

export interface ResolveConflictParams {
  kind: ConflictDialogKind
  staleResult: StaleCheckResult | undefined
  localPushCount: number
  settings: Settings
  /** 起動時の確認など、「Push」を出さない経路 */
  disablePush?: boolean
  /**
   * この同期の中で自動の反映を試した回数（上限の判定に使う）。試すたびに増やすので、
   * 呼び出し元は反映後の再 Push にこの値を引き継ぐ
   */
  attempts?: { used: number }
  /** 無人の自動 Push から。同じ反映失敗が続く間は、同じ通知を出し直さない */
  unattended?: boolean
  /**
   * #399: 呼び出し元の直前のダイアログで、ユーザーがすでに「Push」（手元を優先して送る）を選んでいるとき、
   * そのときのリモート HEAD。自動マージできず、判定の最後の stale のリモート HEAD がこの SHA のままなら、
   * 同じ競合をもう一度聞かず `push` を返す。リモートがさらに進んでいたら（SHA が違う）従来どおり聞く。
   * 「Push」を出せない状態（disablePush）では効かない
   */
  presetPushForRemoteSha?: string
  /**
   * #399: 出力。ダイアログを実際に出したとき、その時点で見せたリモート HEAD（比較のやり直しで変わった後の
   * 最新値）を入れる。呼び出し元は、ユーザーが「Push」を選んだ内容と Push 本体の stale 判定を突き合わせる
   * ために、元の staleResult ではなくこの値を使う（見せていない内容を黙って上書きしないため）
   */
  shownRemoteSha?: { value?: string }
}

/** 実行中の resolveConflict の数（通常は 0 か 1） */
let resolvingCount = 0

/** 直前に通知した反映失敗（リモート SHA と理由）。成功かダイアログで忘れる */
let lastNotifiedFailure: string | null = null

/** 別の経路（通常の Pull / Push）が成功した。次の反映失敗はまた知らせる */
export function forgetNotifiedMergeFailure(): void {
  lastNotifiedFailure = null
}

/**
 * 競合の解決中（比較・ダイアログ・マージ反映の間）か。visibility 復帰時のハング検出などが、
 * 解決中の経路のロックを外から落としたり、ダイアログを再入させたりしないために使う。
 */
export function isResolvingConflict(): boolean {
  return resolvingCount > 0
}

export async function resolveConflict(params: ResolveConflictParams): Promise<ConflictResolution> {
  resolvingCount++
  try {
    return await resolve(params)
  } finally {
    resolvingCount--
  }
}

/**
 * 競合の全経路で同じ手順を通す: 3方向比較 → マージ可能なら反映。
 * 比較の後に変化があれば stale 判定からやり直す。自動の試行が上限に達したら、
 * 変更を捨てないようダイアログ（理由つき・従来の選択肢）に戻す。
 */
async function resolve(params: ResolveConflictParams): Promise<ConflictResolution> {
  const $_ = get(_)
  let staleResult = params.staleResult
  const attempts = params.attempts ?? { used: 0 }
  let analysis: MergeAnalysis = await analyzeConflictMerge(staleResult, params.settings)

  while (analysis.status === 'mergeable' && attempts.used < MERGE_MAX_AUTO_ATTEMPTS) {
    attempts.used++
    const applied = await applyConflictMerge(analysis.plan, params.settings)
    recordDiag('auto-merge', { dialogKind: params.kind, result: applied.status })
    if (applied.status === 'applied') {
      lastNotifiedFailure = null
      if (analysis.plan.changesLocal) showPullToast($_('modal.mergeDone'), 'success')
      return 'merged'
    }
    if (applied.status === 'failed') {
      const failure = `${analysis.plan.remoteSha}:${applied.reason}`
      if (!(params.unattended && failure === lastNotifiedFailure)) {
        showPullToast(
          $_(applied.reason === 'save' ? 'modal.mergeSaveFailed' : 'modal.mergeApplyFailed'),
          'error'
        )
      }
      lastNotifiedFailure = failure
      return 'mergeFailed'
    }
    // changed: 比較後にリモート/ローカルが変わった。stale 判定からやり直す
    staleResult = await executeStaleCheck(params.settings, lastKnownCommitSha.value)
    analysis = await analyzeConflictMerge(staleResult, params.settings)
  }

  lastNotifiedFailure = null
  // #360 T37: やり直した判定が check_failed（リモートの状態が取れない）なら、stale-push に
  // 「Push で上書き」を出さない（Push の入口の判定は通過済みなので、ここで塞がないと上書きできてしまう）
  // #360 T38: 一度も同期していない（stale で localCommitSha が null）のに自動で反映できないときも
  // 「Push で上書き」を出さない。リモートの中身を一度も見ていないので、まず Pull が先
  const neverSynced = staleResult?.status === 'stale' && staleResult.localCommitSha === null
  const disablePush =
    params.disablePush === true ||
    (params.kind === 'stale-push' && staleResult?.status === 'check_failed') ||
    neverSynced
  // #399: 直前の確認で「Push」を選んだ内容と同じリモートへの Push なので、聞き直さない
  if (
    params.presetPushForRemoteSha !== undefined &&
    !disablePush &&
    staleResult?.status === 'stale' &&
    staleResult.remoteCommitSha === params.presetPushForRemoteSha
  ) {
    return 'push'
  }
  if (params.shownRemoteSha) {
    params.shownRemoteSha.value =
      staleResult?.status === 'stale' ? staleResult.remoteCommitSha : undefined
  }
  const choice = await showConflictDialog({
    kind: params.kind,
    staleResult,
    localPushCount: params.localPushCount,
    settings: params.settings,
    merge:
      analysis.status === 'mergeable'
        ? { status: 'unavailable', reason: 'keepsChanging' }
        : analysis,
    disablePush,
  })
  if (choice === 'pull') {
    // 手元に未 Push の変更がある Pull の「Pull で上書き」だけは、衝突した範囲だけをリモートにする
    // （#360 T27）。stale-push / push-hang の「Pull」は従来どおり pull を返し、続く Pull の
    // pull-dirty のダイアログで同じ規則が効く
    if (params.kind === 'pull-dirty' || params.kind === 'startup-dirty') {
      // 全部上書きと伝えたのは、ダイアログ自体が判定不能（試行上限を除く）だったときだけ
      const toldOverwriteAll =
        analysis.status === 'unavailable' && analysis.reason !== 'keepsChanging'
      return await overwriteConflictingOnly(params, toldOverwriteAll)
    }
    return 'pull'
  }
  if (choice === 'push' && !disablePush) return 'push'
  return 'cancel'
}

/**
 * 「Pull で上書き」（pull-dirty / startup-dirty）の中身（#360 T27）。
 *
 * ダイアログを出してから選ぶまでに時間がたつので、選んだ時点のリモートで3方向比較をやり直し、
 * 衝突した項目だけをリモートの状態にして反映する（`merged`。手元のそれ以外の変更は dirty で残る）。
 * 比較できない（基準が無い・手元が欠けうる・オフラインなど）ときは、衝突箇所が分からないので
 * 従来どおり `pull`（呼び出し側が全部上書きの Pull をする）。ただしそれは、ダイアログが判定不能で
 * 「全部上書き」と伝えていた（`toldOverwriteAll`）ときだけ。衝突した範囲だけと伝えていたのに
 * 比べ直しで判定できなくなったときは、全部上書きに落とさず `mergeFailed`（手元を残す）。
 * 反映に失敗した・変わり続けたときは `mergeFailed`（何も進めない。手元は残る）。全部上書きには落とさない。
 */
async function overwriteConflictingOnly(
  params: ResolveConflictParams,
  toldOverwriteAll: boolean
): Promise<ConflictResolution> {
  const $_ = get(_)
  let staleResult = await executeStaleCheck(params.settings, lastKnownCommitSha.value)
  for (let i = 0; i < MERGE_MAX_AUTO_ATTEMPTS; i++) {
    const analysis = await analyzeConflictMerge(staleResult, params.settings, {
      preferRemote: true,
    })
    if (analysis.status !== 'mergeable') {
      // 全部上書きと伝えていたなら従来どおり。衝突した範囲だけと伝えた（または伝えていない）のに
      // 比べ直しで判定できなくなったら、黙って全部上書きにせず、手元を残して中止する
      if (toldOverwriteAll) return 'pull'
      showPullToast($_('modal.pullOverwriteUnavailable'), 'error')
      return 'mergeFailed'
    }
    const applied = await applyConflictMerge(analysis.plan, params.settings)
    recordDiag('auto-merge', { dialogKind: params.kind, result: applied.status })
    if (applied.status === 'applied') {
      lastNotifiedFailure = null
      if (analysis.plan.overwritten > 0) {
        showPullToast(
          $_('modal.pullOverwriteDone', { values: { count: analysis.plan.overwritten } }),
          'success'
        )
      } else if (analysis.plan.changesLocal) {
        // 比べ直したら重なりが無かった（並び順だけの食い違いは衝突に数えない）
        showPullToast($_('modal.pullOverwriteNoOverlap'), 'success')
      }
      return 'merged'
    }
    if (applied.status === 'failed') {
      showPullToast(
        $_(applied.reason === 'save' ? 'modal.mergeSaveFailed' : 'modal.mergeApplyFailed'),
        'error'
      )
      return 'mergeFailed'
    }
    staleResult = await executeStaleCheck(params.settings, lastKnownCommitSha.value)
  }
  showPullToast($_('modal.mergeApplyFailed'), 'error')
  return 'mergeFailed'
}
