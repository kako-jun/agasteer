/**
 * オフラインリーフの「内容がどのリポのものか」の管理（#325）
 *
 * offlineLeafStore の内容は、読み込んだリポ（owner）の DB にだけ保存する。
 * settings.repoName はリポ切替の操作と同時に（rehydrate より先に）変わるので、
 * 保存先の判定には使わない。
 *
 * 切替は detach（切替先を読み込むまで利用不可にする）→ attach（切替先を読み込む）。
 * 利用不可の間はオフラインリーフを開けないので、入力が失われたり別リポへ混ざったり
 * しない。読み込みに失敗した場合も利用不可のままにして、切替先を上書きしない。
 */

import { offlineLeafStore } from './core-state.svelte'
import { leftLeaf, rightLeaf, leftView, rightView } from './pane-state.svelte'
import { readOfflineLeaf, writeOfflineLeaf } from '../data/offline-storage'
import { OFFLINE_LEAF_ID } from '../utils/offline'
import type { Leaf } from '../types'

/** offlineLeafStore の内容の保存先。null はリポに紐づいていない */
let owner: string | null = null
/** detach 済みで読み込み待ちの切替先。null なら利用可能 */
let target: string | null = null
let loading: Promise<void> | null = null
let generation = 0
/** どのリポにも紐づかないまま入力された内容がメモリにだけある */
let memoryOnly = false

function blankStore(): void {
  offlineLeafStore.value = { content: '', badgeIcon: '', badgeColor: '', updatedAt: Date.now() }
}

export function isOfflineLeafAvailable(): boolean {
  return target === null
}

/** offlineLeafStore の変更を保存する。呼び出しは利用可能なときだけ */
export function persistOfflineLeaf(leaf: Leaf): void {
  if (owner === null) {
    memoryOnly = true
    console.error('No repository configured: offline leaf is not persisted')
    return
  }
  memoryOnly = false
  void writeOfflineLeaf(owner, leaf)
}

/**
 * repoKey を読み込むまで利用不可にする。開いているオフラインリーフは閉じる。
 * IME の未確定分を保存するには、呼び出し前に flushAllEditors() すること。
 */
export function detachOfflineLeaf(repoKey: string): void {
  generation++
  loading = null
  owner = null
  target = repoKey
  // どこにも保存されていない内容は、ここで消すと失われるので残す
  if (!memoryOnly) blankStore()
  if (leftLeaf.value?.id === OFFLINE_LEAF_ID) {
    leftLeaf.value = null
    leftView.value = 'home'
  }
  if (rightLeaf.value?.id === OFFLINE_LEAF_ID) {
    rightLeaf.value = null
    rightView.value = 'home'
  }
}

/** repoKey のオフラインリーフを読み込んで利用可能にする。例外は投げない */
export function attachOfflineLeaf(repoKey: string): Promise<void> {
  if (target === null && owner === repoKey) return Promise.resolve()
  if (target !== repoKey) detachOfflineLeaf(repoKey)
  if (loading) return loading

  const myGeneration = generation
  loading = readOfflineLeaf(repoKey).then(
    (saved) => {
      // 読み込み中に別の切替が始まったら結果を捨てる
      if (myGeneration !== generation) return
      if (saved) {
        offlineLeafStore.value = {
          content: saved.content,
          badgeIcon: saved.badgeIcon ?? '',
          badgeColor: saved.badgeColor ?? '',
          updatedAt: saved.updatedAt,
        }
        memoryOnly = false
      } else if (!memoryOnly) {
        blankStore()
      }
      owner = repoKey
      target = null
      loading = null
    },
    (error) => {
      console.error('Failed to load offline leaf from IndexedDB:', error)
      if (myGeneration === generation) loading = null
    }
  )
  return loading
}

/** 読み込みに失敗して利用不可のままなら、読み直す */
export function retryOfflineLeaf(): void {
  if (target !== null && !loading) void attachOfflineLeaf(target)
}
