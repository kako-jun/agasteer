/**
 * 競合の全経路（stale-push / pull-dirty / startup-dirty / push-hang）の共通入口（#321）
 *
 * 3方向比較（conflict-merge.ts）を行い、安全にマージできるなら聞かずに反映してトーストで知らせる。
 * 競合・判定不能のときだけダイアログ（conflict-dialog.ts）で選んでもらう。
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
  /** この同期の中で、すでに自動マージして Push をやり直した回数（上限の判定に使う） */
  autoMergeCount?: number
  /** 無人の自動 Push から。同じ反映失敗が続く間は、同じ通知を出し直さない */
  unattended?: boolean
}

/** 実行中の resolveConflict の数（通常は 0 か 1） */
let resolvingCount = 0

/** 直前に通知した反映失敗（リモート SHA と理由）。成功かダイアログで忘れる */
let lastNotifiedFailure: string | null = null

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
  let attempts = params.autoMergeCount ?? 0
  let analysis: MergeAnalysis = await analyzeConflictMerge(staleResult, params.settings)

  while (analysis.status === 'mergeable' && attempts < MERGE_MAX_AUTO_ATTEMPTS) {
    attempts++
    const applied = await applyConflictMerge(analysis.plan, params.settings)
    recordDiag('auto-merge', { dialogKind: params.kind, result: applied.status })
    if (applied.status === 'applied') {
      lastNotifiedFailure = null
      showPullToast($_('modal.mergeDone'), 'success')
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
  const choice = await showConflictDialog({
    kind: params.kind,
    staleResult,
    localPushCount: params.localPushCount,
    settings: params.settings,
    merge:
      analysis.status === 'mergeable'
        ? { status: 'unavailable', reason: 'keepsChanging' }
        : analysis,
    disablePush: params.disablePush === true,
  } as Parameters<typeof showConflictDialog>[0])
  if (choice === 'pull') return 'pull'
  if (choice === 'push' && params.disablePush !== true) return 'push'
  return 'cancel'
}
