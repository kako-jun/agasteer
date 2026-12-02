/**
 * このタブのメモリにある home のノート/リーフが、そろっているか（#321）
 *
 * 状態は独立した2つの真偽値（CacheState）:
 * - pulledOnce: Pull で全件がそろったことがある。Pull の成功と、変更なしでない Push の成功（#332 B）で立つ
 * - cacheBroken: 欠けうる（欠けや、基準と別の時点の本文が混ざりうる）。Pull の開始とキャッシュの
 *   保存の失敗で立ち、Pull か Push の後に全件がそろったら下ろす
 *
 * 判定はこのタブのメモリの状態で行う。永続の記録（PerRepoState の同名の値）は、IndexedDB の
 * キャッシュをメモリに読み込むときの初期値にだけ使う（記録は全タブで共有するので、他のタブの
 * Pull の成功で、このタブの欠けた内容が完全扱いにならないようにする）。
 *
 * 画面の表示には使わないので、リアクティブにしない。
 */

import type { CacheState } from '../data/storage'

export type LocalCompleteness =
  /** Pull で全件がそろったことがあり、欠けていない。聞かずに自動マージしてよい */
  | 'complete'
  /** 欠けうる。自動マージも無人の自動 Push もしない */
  | 'incomplete'
  /**
   * Pull で全件がそろった記録が無い（この記録を始める前からのキャッシュ）。リモートの内容を取り込む
   * Pull が成功するまで自動マージも無人の自動 Push もしない（#332 D。旧版のアーカイブのキャッシュが古いことがある）。
   * 解除は Pull の成功か手動 Push の成功
   */
  | 'unknown'

// 何も読み込んでいない間は、そろっていると扱わない
let pulledOnce = false
let cacheBroken = false
let pauseNotified = false

export function getLocalCompleteness(): LocalCompleteness {
  if (cacheBroken) return 'incomplete'
  return pulledOnce ? 'complete' : 'unknown'
}

export function isLocalIncomplete(): boolean {
  return cacheBroken
}

/** キャッシュをメモリに読み込んだ（起動・リポ切替） */
export function resetLocalCompleteness(state: CacheState): void {
  pulledOnce = state.pulledOnce
  cacheBroken = state.cacheBroken
  pauseNotified = false
}

/** 欠けうるかを変える（Pull がキャッシュを消し始めた / 失敗した Pull の内容を書き戻した） */
export function setLocalCacheBroken(broken: boolean): void {
  cacheBroken = broken
  if (!broken) pauseNotified = false
}

/** Pull が成功して、全件がメモリにそろった */
export function markLocalPulled(): void {
  resetLocalCompleteness({ pulledOnce: true, cacheBroken: false })
}

/** Push が成功して、リモートと手元が揃った。欠けうる内容はリモートと同じになったので解く */
export function markLocalPushed(): void {
  setLocalCacheBroken(false)
}

/** 自動 Push の停止を画面に知らせるのは一度だけ。今知らせるべきなら true */
export function takeAutoPushPauseNotice(): boolean {
  if (pauseNotified) return false
  pauseNotified = true
  return true
}
