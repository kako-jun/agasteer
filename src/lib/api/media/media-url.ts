/**
 * メディア URL の形式の振り分け（純粋層。#383 PR 11a・設計書 gitlab-design.md §1.7 E-2）
 *
 * メディア URL がどの同期先のものかは、URL のホストで決める（今の設定の同期先では決めない）。
 * ノートに残った URL は、同期先を移ったあとも元の同期先のものなので、URL を読んでから、
 * その同期先のメディアの操作（`api/remote` の `createMediaRemote`）を選ぶ。
 *
 * 形式ごとの組み立て・解析・本文スキャン用のパターンは `MediaUrlFormat` にまとめ、
 * 認識する形式は `MEDIA_URL_FORMATS` に並べる。今は GitHub だけ。GitLab の形式
 * （`https://gitlab.com/{ns…}/{project}-media/-/raw/main/{file}`）は PR 11b でここに足す。
 * GitHub の形式は `naming.ts` の関数をそのまま使う（正規表現・URL は 1 文字も変えない）。
 *
 * 解析の結果はブランチを持たない（#264: URL のブランチのセグメントは取得に使わない契約を、型で守る）。
 */

import { buildRawMediaUrl, parseRawMediaUrl, RAW_MEDIA_URL_SCAN_PATTERN } from './naming'

/** メディアを置く同期先 */
export type MediaProvider = 'github' | 'gitlab'

/** メディアリポの中の 1 ファイル（同期先に依らない形） */
export interface MediaFileRef {
  /** メディアリポのフルパス（GitHub は `owner/repo-media`、GitLab は `namespace/…/project-media`） */
  repoPath: string
  /** リポのルート直下のファイル名 */
  path: string
}

/** URL から読んだメディアの置き場 */
export interface MediaLocation extends MediaFileRef {
  provider: MediaProvider
}

/** 1 つの同期先のメディア URL の形式 */
export interface MediaUrlFormat {
  provider: MediaProvider
  /** メディアリポのフルパスとファイル名から URL を作る */
  build(repoPath: string, fileName: string): string
  /** この形式の URL なら置き場を返す。違えば null */
  parse(url: string): MediaFileRef | null
  /** 本文から候補を拾う非アンカー・global のパターン（拾ったものは `parse` で確かめる） */
  scanPattern: RegExp
}

/** GitHub の形式（`https://raw.githubusercontent.com/{owner}/{repo}-media/main/{file}`） */
export const GITHUB_MEDIA_URL_FORMAT: MediaUrlFormat = {
  provider: 'github',
  build: buildRawMediaUrl,
  parse(url) {
    const parsed = parseRawMediaUrl(url)
    return parsed ? { repoPath: parsed.repoFullName, path: parsed.path } : null
  },
  scanPattern: RAW_MEDIA_URL_SCAN_PATTERN,
}

/** 認識するメディア URL の形式（PR 11b で GitLab を足す） */
export const MEDIA_URL_FORMATS: readonly MediaUrlFormat[] = [GITHUB_MEDIA_URL_FORMAT]

/** メディア URL を、どの形式でも読めるか試して置き場を返す。どれでもなければ null */
export function parseMediaUrl(url: string): MediaLocation | null {
  for (const format of MEDIA_URL_FORMATS) {
    const ref = format.parse(url)
    if (ref) return { provider: format.provider, ...ref }
  }
  return null
}
