/**
 * アーカイブに未 Push の変更があるかの記録（リポごと・永続化。#326）
 *
 * アーカイブは起動のたびに GitHub から読み直すので、前回の起動で Push していない変更は
 * IndexedDB のキャッシュにしか残らない。この記録がある間は、
 * - アーカイブを読み込めていない状態では Push しない（Home からの移動だけが反映されるのを防ぐ）
 * - 読み込みでキャッシュを黙って上書きしない（archive-load.svelte.ts）
 */

import { currentRepoKey, getPerRepoState, setPerRepoState } from './storage'

export function hasUnpushedArchive(): boolean {
  const key = currentRepoKey()
  return !!key && getPerRepoState(key).archiveUnpushed === true
}

export function setUnpushedArchive(value: boolean): void {
  const key = currentRepoKey()
  // アーカイブの本文編集は入力のたびに来るので、変化があるときだけ書き込む
  if (!key || hasUnpushedArchive() === value) return
  setPerRepoState(key, { archiveUnpushed: value })
}
