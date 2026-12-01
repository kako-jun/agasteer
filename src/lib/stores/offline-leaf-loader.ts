/**
 * オフラインリーフの読み込みと、他のタブの内容の反映（#325）
 *
 * 読み込み（と旧保存先からの移行）が終わるまでは利用不可にする。利用不可の間は開くことも
 * 変更することもできないので、保存済みの内容を空の内容で上書きしない。失敗した場合も
 * 利用不可のままにして、次に開こうとした時に読み直す。
 */

import { get } from 'svelte/store'
import { _ } from '../i18n'
import { showPullToast } from '../ui/ui.svelte'
import { offlineLeafStore } from './core-state.svelte'
import { syncLeafEditors } from './editor-registry'
import {
  readOfflineLeaf,
  adoptOfflineRecord,
  holdIncomingOfflineLeaf,
  hasIncomingOfflineLeaf,
  releaseIncomingOfflineLeaf,
  setOfflineStorageListener,
} from '../data/offline-storage'
import { migrateLegacyOfflineLeaves } from '../data/offline-migration'
import { createOfflineLeaf, OFFLINE_LEAF_ID } from '../utils/offline'
import type { Leaf } from '../types'

let available = false
let loading: Promise<void> | null = null
/** IME 変換中はエディタの内容を差し替えない */
let composing = false
let listening = false

const notifyError = (key: string) => showPullToast(get(_)(key), 'error')

export function isOfflineLeafAvailable(): boolean {
  return available
}

function showInStore(leaf: Leaf): void {
  offlineLeafStore.value = {
    content: leaf.content,
    badgeIcon: leaf.badgeIcon ?? '',
    badgeColor: leaf.badgeColor ?? '',
    updatedAt: leaf.updatedAt,
  }
}

/** 他のタブの内容を、ストアと開いているエディタに反映する */
function applyIncoming(): void {
  if (composing || !hasIncomingOfflineLeaf()) return
  const { content, badgeIcon, badgeColor, updatedAt } = offlineLeafStore.value
  const result = releaseIncomingOfflineLeaf({
    ...createOfflineLeaf(content, badgeIcon, badgeColor),
    updatedAt,
  })
  if (!result) return
  showInStore(result.leaf)
  syncLeafEditors(OFFLINE_LEAF_ID, createOfflineLeaf(result.leaf.content).content)
  if (result.combined) notifyError('toast.offlineLeafCombined')
}

async function refreshFromOtherTab(): Promise<void> {
  // 読み込み中の通知は、読み込みの後に読み直す。読み込めていなければ、次に読む時に反映される
  await loading
  if (!available) return
  const record = await readOfflineLeaf()
  if (record && holdIncomingOfflineLeaf(record)) applyIncoming()
}

function listen(): void {
  if (listening) return
  listening = true
  setOfflineStorageListener({
    externalChange: () => {
      refreshFromOtherTab().catch((error) => {
        console.error('Failed to reload the offline leaf:', error)
      })
    },
    incomingHeld: applyIncoming,
    saveFailed: () => notifyError('toast.offlineLeafSaveFailed'),
  })
  if (typeof document === 'undefined') return
  document.addEventListener('compositionstart', () => (composing = true), true)
  document.addEventListener(
    'compositionend',
    () => {
      composing = false
      // エディタが確定した内容を反映した後に合わせる
      setTimeout(applyIncoming, 0)
    },
    true
  )
}

/** 読み込んで利用可能にする。読み込み済み・読み込み中なら何も重ねない。例外は投げない */
export function loadOfflineLeafStore(): Promise<void> {
  if (available) return Promise.resolve()
  listen()
  loading ??= (async () => {
    // 期間限定の移行（削除予定: 2027-03-01 以降。この 2 行と import を消す）
    const { incomplete } = await migrateLegacyOfflineLeaves()
    if (incomplete) notifyError('toast.offlineLeafMigrationIncomplete')

    const saved = await readOfflineLeaf()
    adoptOfflineRecord(saved)
    if (saved) showInStore(saved)
    available = true
  })()
    .catch((error) => {
      console.error('Failed to load offline leaf from IndexedDB:', error)
      notifyError('toast.offlineLeafLoadFailed')
    })
    .finally(() => {
      loading = null
    })
  return loading
}
