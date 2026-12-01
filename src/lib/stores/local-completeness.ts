/**
 * このタブのメモリにある home のノート/リーフが、そろっているか（#321）
 *
 * 判定はこのタブのメモリの状態で行う。永続の記録（PerRepoState.cacheIncomplete）は、
 * IndexedDB のキャッシュをメモリに読み込むときの初期値にだけ使う（記録は全タブで共有するので、
 * 他のタブの Pull の成功で、このタブの欠けた内容が完全扱いにならないようにする）。
 *
 * 画面の表示には使わないので、リアクティブにしない。
 */

import type { CacheRecord } from '../data/storage'

export type LocalCompleteness =
  /** Pull で全件を読み込んだ記録がある。聞かずに自動マージしてよい */
  | 'complete'
  /**
   * Pull が完了していない内容（欠けや、基準と別の時点の本文が混ざりうる）。
   * 自動マージも無人の自動 Push もしない
   */
  | 'incomplete'
  /**
   * 記録が無い（この記録を始める前からのキャッシュ）。Pull が一度成功するまで自動マージしない。
   * 自動 Push はこれまでどおり
   */
  | 'unknown'

// 何も読み込んでいない間は、そろっていると扱わない
let state: LocalCompleteness = 'unknown'
// 欠けうる内容のうち、元が「記録なし」のもの（保存に失敗しただけで、Pull の記録は無い）
let withoutRecord = false
let pauseNotified = false

/** 永続の記録（CacheRecord。無し=分からない）を状態にする */
function fromRecord(record: CacheRecord | undefined): LocalCompleteness {
  if (record === undefined) return 'unknown'
  return record ? 'incomplete' : 'complete'
}

export function getLocalCompleteness(): LocalCompleteness {
  return state
}

export function isLocalIncomplete(): boolean {
  return state === 'incomplete'
}

/** Pull がキャッシュを消し始めた */
export function markLocalIncomplete(): void {
  state = 'incomplete'
}

/** キャッシュをメモリに読み込んだ（起動・リポ切替・バックアップの書き戻し） */
export function resetLocalCompleteness(record: CacheRecord | undefined): void {
  state = fromRecord(record)
  withoutRecord = record === 'noRecord'
  pauseNotified = false
}

/** Pull が成功して、全件がメモリにそろった */
export function markLocalPulled(): void {
  resetLocalCompleteness(false)
}

/**
 * Push が成功して、リモートと手元が揃った。欠けうる内容はリモートと同じになったので解く。
 * 記録の無い内容は、Pull が成功するまで「分からない」のまま
 */
export function markLocalPushed(): void {
  if (state === 'incomplete') resetLocalCompleteness(withoutRecord ? undefined : false)
}

/** 自動 Push の停止を画面に知らせるのは一度だけ。今知らせるべきなら true */
export function takeAutoPushPauseNotice(): boolean {
  if (pauseNotified) return false
  pauseNotified = true
  return true
}
