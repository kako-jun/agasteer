/**
 * アーカイブの端末キャッシュ（IndexedDB）の読み出しとメモリへの読み込み（#332 D）
 *
 * アーカイブのキャッシュは常に「最後に同期したコミット（lastKnownCommitSha）の内容 ＋ この端末の
 * 未 Push の編集」を保つ。アーカイブを開く・Push する・マージする時は、通信せずにこのキャッシュを
 * 使う（読み直すと未 Push の移動を失う）。最新の内容は、通常の Pull がアーカイブも同じコミットから
 * 読み直して揃える。
 *
 * キャッシュはリポごとの DB にある。リポ切替が保留される間は、設定のリポ名が新リポで、開いている
 * DB は旧リポのままになる。その間に読むと別リポの内容を表示・送信するので、読む前に DB が設定の
 * リポのものかを確かめ、違うなら読まない（'blocked'）。
 */

import type { Leaf, Note } from './types'
import { getSyncTarget } from './sync/sync-target'
import {
  settings,
  archiveNotes,
  archiveLeaves,
  isArchiveLoaded,
  archiveLeafStatsStore,
  setArchiveBaseline,
} from './stores'
import { appState } from './app-state.svelte'
import { loadArchiveCacheForRepo } from './data'

export interface ArchiveCacheContent {
  notes: Note[]
  leaves: Leaf[]
}

/**
 * アーカイブのキャッシュを読む。キャッシュが空なら空の配列、設定のリポのキャッシュでない
 * （リポ切替が保留中、または読んでいる間に切り替わった）なら null（読まない）
 */
export async function readArchiveCache(): Promise<ArchiveCacheContent | null> {
  // 保留中の rehydrate がある間は読まない。DB のリポ名の確認（loadArchiveCacheForRepo）だけでは足りない:
  // 切替 A→B→A のように設定が元のリポへ戻っていても、ストアは切替でリセット済みで rehydrate がまだ
  // 終わっておらず、DB のリポ名は設定と一致する。この間の内容は信用しない
  if (appState.pendingRehydrateRepo) return null
  const repoKey = getSyncTarget(settings.value).key
  const cache = await loadArchiveCacheForRepo(repoKey)
  // 読んでいる間に設定のリポが変わった、または切替が保留になった場合も捨てる。
  // DB 側の確認は「読み始めたリポ」との一致だけを見るので、設定の変化はここで見る
  if (!cache || getSyncTarget(settings.value).key !== repoKey || appState.pendingRehydrateRepo) {
    return null
  }
  return cache
}

/** キャッシュが空でない（アーカイブを使っている端末）か */
export function hasArchiveCacheContent(cache: ArchiveCacheContent): boolean {
  return cache.notes.length > 0 || cache.leaves.length > 0
}

export type ArchiveCacheLoadResult =
  /** キャッシュをメモリに読み込んだ */
  | 'loaded'
  /** すでにメモリにある */
  | 'already'
  /** キャッシュが空（アーカイブを使っていない） */
  | 'empty'
  /** 別リポのキャッシュを読みかねない状態（リポ切替の保留中）。読まない */
  | 'blocked'

/**
 * キャッシュをメモリ（アーカイブのストア）に読み込む。通信しない。
 * アーカイブを開く時と、Push・マージが「アーカイブを使っている端末」の内容を比較・送信する前に使う。
 * ベースラインは exact=false（キャッシュには未 Push の編集が入りうる）
 */
export async function loadArchiveCacheIntoMemory(): Promise<ArchiveCacheLoadResult> {
  if (isArchiveLoaded.value) return 'already'
  const cache = await readArchiveCache()
  if (cache === null) return 'blocked'
  // 読んでいる間に、別の経路がロードを終えた（その内容を上書きしない）
  if (isArchiveLoaded.value) return 'already'
  if (!hasArchiveCacheContent(cache)) return 'empty'
  archiveNotes.value = cache.notes
  archiveLeaves.value = cache.leaves
  isArchiveLoaded.value = true
  setArchiveBaseline(cache.notes, cache.leaves, false)
  // キャッシュから統計を再構築する
  archiveLeafStatsStore.rebuild(cache.leaves, cache.notes)
  return 'loaded'
}
