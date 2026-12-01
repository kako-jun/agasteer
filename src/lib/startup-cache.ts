import type { Leaf, Metadata, Note, StaleCheckResult } from './types'

export interface PersistedStartupCache {
  notes: Note[]
  leaves: Leaf[]
  metadata: Metadata | null
  lastPulledPushCount: number | null
  wasDirty: boolean
  /** 内容を読む前の時点の PerRepoState.pulledOnce / cacheBroken（#321） */
  pulledOnce?: boolean
  cacheBroken?: boolean
}

export interface StartupCacheDecisionInput {
  lastKnownCommitSha: string | null
  staleResult: StaleCheckResult | null
  cache: PersistedStartupCache
}

/**
 * 起動時に full pull をスキップしてローカルキャッシュを採用してよいか判定する。
 *
 * 条件:
 * - 過去に同期済み（lastKnownCommitSha !== null）
 * - 直前の stale check で remote HEAD が一致
 * - ローカルに未Push変更が残っていない
 * - Pull が途中で終わったキャッシュではない（欠けた内容を同期済みとして扱わない。#321）
 * - Pull で全件がそろった記録がある（記録を始める前からの clean なキャッシュは、欠けていないと
 *   言えないので 1 回 Pull し直す。#332）
 * - Priority badge / pushCount を復元するための metadata がある
 */
export function shouldUseStartupCache(input: StartupCacheDecisionInput): boolean {
  return (
    input.lastKnownCommitSha !== null &&
    input.staleResult?.status === 'up_to_date' &&
    !input.cache.wasDirty &&
    !input.cache.cacheBroken &&
    input.cache.pulledOnce === true &&
    input.cache.metadata !== null &&
    input.cache.lastPulledPushCount !== null
  )
}
