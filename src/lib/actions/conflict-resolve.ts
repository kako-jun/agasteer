/**
 * 競合の全経路（stale-push / pull-dirty / startup-dirty / push-hang）の共通入口（#321）
 *
 * 3方向比較（conflict-merge.ts）を行い、安全にマージできて手元の削除を含まないなら、聞かずに反映して
 * トーストで知らせる。手元の削除がリモートに反映される場合は、消えるものを示して確認する。
 * 競合・判定不能のときは従来の選択肢のダイアログ（conflict-dialog.ts）で選んでもらう。
 * 経路ごとの続き（再 Push / Pull 完了 / やり直し）は呼び出し側が結果を見て決める。
 */

import type { Settings, StaleCheckResult } from '../types'
import { get } from 'svelte/store'
import { _ } from '../i18n'
import { showPullToast } from '../ui'
import { executeStaleCheck, lastKnownCommitSha } from '../stores'
import { MERGE_MAX_AUTO_ATTEMPTS } from '../sync/constants'
import { recordDiag } from '../diagnostics/record'
import { showConflictDialog, showDeletionConfirm, type ConflictDialogKind } from './conflict-dialog'
import { declineDeletions, clearDeclinedDeletions } from '../stores/local-completeness'
import {
  analyzeConflictMerge,
  applyConflictMerge,
  type MergeAnalysis,
  type MergeDeletion,
} from './conflict-merge'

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

/** 確認で示した項目の識別子（パスも含め、示したものと同じであることを確かめる） */
const deletionKey = (d: MergeDeletion) => `${d.world}:${d.id}:${d.path}`

/**
 * 競合の全経路で同じ手順を通す: 3方向比較 → マージ可能なら（削除があれば確認して）反映。
 * 比較の後に変化があれば stale 判定からやり直す。確認で示していない削除が増えていれば聞き直す。
 * 自動の試行が上限に達したら、変更を捨てないようダイアログ（理由つき・従来の選択肢）に戻す。
 */
async function resolve(params: ResolveConflictParams): Promise<ConflictResolution> {
  const $_ = get(_)
  let staleResult = params.staleResult
  const attempts = params.attempts ?? { used: 0 }
  const approved = new Set<string>()
  // 記録するリポは解決を始めた時点のもの
  const repoName = params.settings.repoName
  let analysis: MergeAnalysis = await analyzeConflictMerge(staleResult, params.settings)

  while (analysis.status === 'mergeable' && attempts.used < MERGE_MAX_AUTO_ATTEMPTS) {
    const { deletions } = analysis.plan
    if (deletions.some((d) => !approved.has(deletionKey(d)))) {
      lastNotifiedFailure = null
      if (!(await showDeletionConfirm(params.kind, deletions))) {
        declineDeletions(repoName)
        return 'cancel'
      }
      for (const d of deletions) approved.add(deletionKey(d))
    }
    attempts.used++
    const applied = await applyConflictMerge(analysis.plan, params.settings)
    recordDiag('auto-merge', { dialogKind: params.kind, result: applied.status })
    if (applied.status === 'applied') {
      lastNotifiedFailure = null
      clearDeclinedDeletions(repoName)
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
