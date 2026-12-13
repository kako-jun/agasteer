/**
 * メディア URL の形式の振り分け（純粋層。#383 PR 11a・11b、設計書 gitlab-design.md §1.7 E-2）
 *
 * メディア URL がどの同期先のものかは、URL のホストで決める（今の設定の同期先では決めない）。
 * ノートに残った URL は、同期先を移ったあとも元の同期先のものなので、URL を読んでから、
 * その同期先のメディアの操作（`api/remote` の `createMediaRemote`）を選ぶ。
 *
 * 形式ごとの組み立て・解析・本文スキャン用のパターンは `MediaUrlFormat` にまとめ、
 * 認識する形式は `MEDIA_URL_FORMATS` に並べる（GitHub・GitLab）。
 * GitHub の形式は `naming.ts` の関数をそのまま使う（正規表現・URL は 1 文字も変えない）。
 * GitLab の形式は GitLab の Web の raw URL と同じ形（`https://gitlab.com/{ns…}/{project}-media/-/raw/main/{file}`）。
 * `/-/` がプロジェクトのパスとブランチ以降の区切りになるので、サブグループ（複数階層）でも一意に読める。
 *
 * 解析の結果はブランチを持たない（#264: URL のブランチのセグメントは取得に使わない契約を、型で守る）。
 */

import {
  buildRawMediaUrl,
  MEDIA_BRANCH,
  MEDIA_FILE_NAME_PATTERN,
  MEDIA_REPO_SUFFIX,
  parseRawMediaUrl,
  RAW_MEDIA_URL_SCAN_PATTERN,
} from './naming'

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

/** GitLab のパスの 1 段の文字（設計書 §1.9。`.` だけの段と `-` だけの段は `parse` で拒否する） */
const GITLAB_SEGMENT_PATTERN = '[A-Za-z0-9_.-]+'

/** `{ns…}/{project}-media`（2 段以上。最後の段は `-media` で終わる） */
const GITLAB_MEDIA_REPO_PATTERN = `(?:${GITLAB_SEGMENT_PATTERN}/)+${GITLAB_SEGMENT_PATTERN}${MEDIA_REPO_SUFFIX}`

/**
 * GitLab のメディア URL の厳格パターン（E-2）。パース結果は認証付き fetch の宛先組み立てに使うので、
 * 組み立てる URL の構造だけを受ける: ホストは `gitlab.com` だけ、プロジェクトは `-media` 必須（任意の
 * プロジェクトへの認証付き fetch を封じる）、ブランチのセグメントは `main` 固定（取得には使わない）、
 * ファイルはルート直下の 1 段（GitHub と同じ文字クラス）
 */
const GITLAB_MEDIA_URL_PATTERN = new RegExp(
  `^https://gitlab\\.com/(${GITLAB_MEDIA_REPO_PATTERN})/-/raw/${MEDIA_BRANCH}/(${MEDIA_FILE_NAME_PATTERN})$`
)

/** 本文スキャン用の非アンカー・global 版（孤児検出）。parse と同じ部品から組み立てる */
const GITLAB_MEDIA_URL_SCAN_PATTERN = new RegExp(
  `https://gitlab\\.com/${GITLAB_MEDIA_REPO_PATTERN}/-/raw/${MEDIA_BRANCH}/${MEDIA_FILE_NAME_PATTERN}`,
  'g'
)

/** `.`・`..` のような点だけの段（パスの移動）と、区切りの `-` だけの段は受けない */
function isUnsafeSegment(segment: string): boolean {
  return /^\.+$/.test(segment) || segment === '-'
}

/** GitLab の形式（`https://gitlab.com/{ns…}/{project}-media/-/raw/main/{file}`） */
export const GITLAB_MEDIA_URL_FORMAT: MediaUrlFormat = {
  provider: 'gitlab',
  build(repoPath, fileName) {
    return `https://gitlab.com/${repoPath}/-/raw/${MEDIA_BRANCH}/${fileName}`
  },
  parse(url) {
    const match = GITLAB_MEDIA_URL_PATTERN.exec(url)
    if (!match) return null
    const [, repoPath, path] = match
    if (repoPath.split('/').some(isUnsafeSegment) || /^\.+$/.test(path)) return null
    return { repoPath, path }
  },
  scanPattern: GITLAB_MEDIA_URL_SCAN_PATTERN,
}

/** 認識するメディア URL の形式。ホストが違うので、どの URL もどれか 1 つにしか合わない */
export const MEDIA_URL_FORMATS: readonly MediaUrlFormat[] = [
  GITHUB_MEDIA_URL_FORMAT,
  GITLAB_MEDIA_URL_FORMAT,
]

/** メディア URL を、どの形式でも読めるか試して置き場を返す。どれでもなければ null */
export function parseMediaUrl(url: string): MediaLocation | null {
  for (const format of MEDIA_URL_FORMATS) {
    const ref = format.parse(url)
    if (ref) return { provider: format.provider, ...ref }
  }
  return null
}
