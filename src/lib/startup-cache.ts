import type { CacheRecord } from './data/storage'
import type { Leaf, Metadata, Note, StaleCheckResult } from './types'

export interface PersistedStartupCache {
  notes: Note[]
  leaves: Leaf[]
  metadata: Metadata | null
  lastPulledPushCount: number | null
  wasDirty: boolean
  /** PerRepoState.cacheIncomplete（CacheRecord。無し=分からない。#321） */
  cacheRecord?: CacheRecord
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
 * - Priority badge / pushCount を復元するための metadata がある
 */
export function shouldUseStartupCache(input: StartupCacheDecisionInput): boolean {
  return (
    input.lastKnownCommitSha !== null &&
    input.staleResult?.status === 'up_to_date' &&
    !input.cache.wasDirty &&
    !input.cache.cacheRecord &&
    input.cache.metadata !== null &&
    input.cache.lastPulledPushCount !== null
  )
}
