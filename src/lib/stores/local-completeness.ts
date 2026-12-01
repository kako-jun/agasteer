/**
 * このタブのメモリにある home のノート/リーフを、聞かずに送ってよいか（#321）
 *
 * 判定はこのタブのメモリの状態で行う。永続の記録（PerRepoState.cacheIncomplete）は、
 * IndexedDB のキャッシュをメモリに読み込むときの初期値にだけ使う（記録は全タブで共有するので、
 * 他のタブの Pull の成功で、このタブの欠けた内容が完全扱いにならないようにする）。
 *
 * 画面の表示には使わないので、リアクティブにしない。
 */

/** 無人の自動 Push を止めている理由 */
export type AutoPushPauseReason =
  /** Pull が完了していない内容（欠けや、基準と別の時点の本文が混ざりうる） */
  | 'localIncomplete'
  /** 削除を含むマージを利用者がキャンセルした（自動 Push が同じ削除を送らないように） */
  | 'deletionDeclined'

let incomplete = false
let declined = false
let notified: AutoPushPauseReason | null = null

export function isLocalIncomplete(): boolean {
  return incomplete
}

export function setLocalIncomplete(value: boolean): void {
  incomplete = value
}

export function declineDeletions(): void {
  declined = true
}

/** 削除を含めて反映できた、または削除の無いマージを反映できた */
export function clearDeclinedDeletions(): void {
  declined = false
}

/** キャッシュを読み込み直した（起動・リポ切替）。前の内容についての状態は持ち越さない */
export function resetLocalCompleteness(value: boolean): void {
  incomplete = value
  declined = false
  notified = null
}

/** リモートと手元が揃った（Pull の成功、または Push の成功） */
export function markLocalSynced(): void {
  resetLocalCompleteness(false)
}

export function autoPushPauseReason(): AutoPushPauseReason | null {
  if (incomplete) return 'localIncomplete'
  return declined ? 'deletionDeclined' : null
}

/** 停止を画面に知らせるのは理由ごとに一度だけ。今知らせるべきなら true */
export function takeAutoPushPauseNotice(reason: AutoPushPauseReason): boolean {
  if (notified === reason) return false
  notified = reason
  return true
}
