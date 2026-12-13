/**
 * 契約テストの使い捨てブランチの名前（GitHub・GitLab 共通。#376・#385）。
 * `contract-<yyyymmddThhmmssZ>-<乱数>`。中断で残ったものを、名前の日時から古さを判断して掃除する。
 */

/** contract-<日時>-<乱数> */
export function makeBranchName(now: Date = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  const rand = Math.random().toString(36).slice(2, 8)
  return `contract-${stamp}-${rand}`
}

/** ブランチ名 contract-<yyyymmddThhmmssZ>-<乱数> から作成時刻を読む。読めなければ null */
export function branchCreatedAt(name: string): number | null {
  const m = /^contract-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-/.exec(name)
  if (!m) return null
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
}

/** 掃除の対象か（既定ブランチでなく、contract- で始まり、名前の日時が maxAgeMs より古い） */
export function isStaleContractBranch(
  name: string,
  defaultBranch: string,
  now: number,
  maxAgeMs = 24 * 60 * 60 * 1000
): boolean {
  if (name === defaultBranch || !name.startsWith('contract-')) return false
  const at = branchCreatedAt(name)
  return at !== null && now - at > maxAgeMs
}
