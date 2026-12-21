/**
 * `lastKnownCommitSha` の由来の保持（#316）
 *
 * stale 判定の「ref 追従遅れ」救済は、根拠が強いケースにだけ広げる:
 * - 由来が Push 成功（この端末が送って成功応答を受けたコミット）で、
 *   その SHA と Push 開始時に読んだ親 SHA が分かっているときだけ救済対象にする。
 * - Pull で揃えた SHA や、起動時・リポ切替時に localStorage から復元した SHA には
 *   救済を広げない（復元値は「いつの・誰の同期か」が分からないため）。
 *
 * 状態はこのタブのメモリだけに持つ。リロードすると消えるが、その時点で
 * `lastKnownCommitSha` は「復元」由来になるのが正しい（救済は効かなくなるが、
 * 通常の stale 判定は従来どおり動く）。
 */

export type LastKnownOrigin = 'push' | 'pull' | 'restore'

export interface LastKnownContext {
  origin: LastKnownOrigin
  /** 由来が Push 成功のとき、そのコミット SHA */
  pushSha: string | null
  /** 由来が Push 成功のとき、Push 開始時に読んだ親 SHA（無ければ null） */
  pushParentSha: string | null
}

let recordedSha: string | null = null
let context: LastKnownContext = { origin: 'restore', pushSha: null, pushParentSha: null }

/** Push 成功で `lastKnownCommitSha` を更新するときに呼ぶ（親 SHA も一緒に保持する） */
export function markLastKnownFromPush(sha: string, parentSha: string | null): void {
  recordedSha = sha
  context = { origin: 'push', pushSha: sha, pushParentSha: parentSha }
}

/** Pull 成功・マージ反映など、リモートに揃えたときに呼ぶ（救済対象にはしない） */
export function markLastKnownFromPull(sha: string): void {
  recordedSha = sha
  context = { origin: 'pull', pushSha: null, pushParentSha: null }
}

/** 起動時・リポ切替時の復元で `lastKnownCommitSha` を差し替えるときに呼ぶ */
export function markLastKnownFromRestore(sha: string | null): void {
  recordedSha = sha
  context = { origin: 'restore', pushSha: null, pushParentSha: null }
}

/**
 * いま保持している SHA に対する由来を返す。引数の SHA が記録と一致しない
 * （記録後に別の経路で SHA が差し替わった）場合は null を返し、救済を効かせない。
 */
export function getLastKnownContext(sha: string | null): LastKnownContext | null {
  if (!sha || sha !== recordedSha) return null
  return context
}

/** テスト用: 記録を初期状態に戻す */
export function resetLastKnownContext(): void {
  recordedSha = null
  context = { origin: 'restore', pushSha: null, pushParentSha: null }
}
