/**
 * オフラインリーフの読み込み（#325）
 *
 * 読み込み（と旧保存先からの移行）が終わるまでは利用不可にする。利用不可の間は開くことも
 * 変更することもできないので、保存済みの内容を空の内容で上書きしない。失敗した場合も
 * 利用不可のままにして、次に開こうとした時に読み直す。
 */

import { offlineLeafStore } from './core-state.svelte'
import { readOfflineLeaf } from '../data/offline-storage'
import { migrateLegacyOfflineLeaves } from '../data/offline-migration'

let available = false
let loading: Promise<void> | null = null

export function isOfflineLeafAvailable(): boolean {
  return available
}

/** 読み込んで利用可能にする。読み込み済み・読み込み中なら何も重ねない。例外は投げない */
export function loadOfflineLeafStore(): Promise<void> {
  if (available) return Promise.resolve()
  loading ??= (async () => {
    // 期間限定の移行（削除予定: 2027-03-01 以降。この 1 行と import を消す）
    await migrateLegacyOfflineLeaves()
    const saved = await readOfflineLeaf()
    if (saved) {
      offlineLeafStore.value = {
        content: saved.content,
        badgeIcon: saved.badgeIcon ?? '',
        badgeColor: saved.badgeColor ?? '',
        updatedAt: saved.updatedAt,
      }
    }
    available = true
  })()
    .catch((error) => {
      console.error('Failed to load offline leaf from IndexedDB:', error)
    })
    .finally(() => {
      loading = null
    })
  return loading
}
