/**
 * メディアの操作の抽象（#383 PR 11a。設計書 gitlab-design.md §1.1 の表の最後の行・§1.7 E-1・E-2）
 *
 * メディア添付は、ノートのリポとは別の `{ノートのリポ}-media` に置く。上の層（`api/media.ts`・
 * `api/media-library.ts`）は、pending キュー・キャッシュ・直列化・errorKind を持ち、
 * 同期先への通信はこの `MediaRemote` だけを通す（`SyncRemote.media`・`createMediaRemote`）。
 * GitHub の応答の形（`default_branch`・`commit.sha`・`tree.sha`・`truncated`）と 409・422 の意味は
 * GitHub 版（`github-media.ts`）の外に出さない。
 *
 * - 通信の例外（ネットワーク・タイムアウトの中断）は投げる。上の層が今と同じ場所で受ける
 *   （受けたときの errorKind とコンソールの記録は上の層が決める）
 * - `unsupported`: この同期先ではまだできない。GitLab は PR 11b まで、全部の操作がこれを返す。
 *   履歴の畳み込みは GitLab では原理的にできないので、11b のあとも `'unsupported'` を返す（E-1）
 */

import type { MediaFileRef, MediaProvider } from '../media/media-url'
import type { GitTreeItem } from '../media/library'

export type { MediaFileRef, MediaProvider }

/** HTTP ステータスが成功でない */
export interface MediaHttpFailure {
  kind: 'failed'
  httpStatus: number
}

/** この同期先ではまだできない（GitLab は PR 11b まで） */
export interface MediaUnsupported {
  kind: 'unsupported'
}

/** メディアリポの確保（無ければ作る） */
export type MediaEnsureRepoResult = { kind: 'ok' } | MediaHttpFailure | MediaUnsupported

/** ファイルがリポにあるか（内容アドレスの重複排除と、畳み込みの後の確かめに使う） */
export type MediaExistsResult =
  | { kind: 'present' }
  | { kind: 'absent' }
  | MediaHttpFailure
  | MediaUnsupported

/**
 * 変更（アップロード・削除）が作ったコミット。履歴の畳み込みに渡すだけで、上の層は中を読まない。
 * `treeSha` は GitHub の畳み込みが使う（tree SHA の無い同期先は null）
 */
export interface MediaMutation {
  commitSha: string
  treeSha: string | null
}

/**
 * アップロード・削除の結果。`mutation` は、応答からコミットを読めなかったとき
 * （GitHub の 422 の並行作成・本文の途切れ）null で、畳み込みを省く
 */
export type MediaMutationResult =
  | { kind: 'ok'; mutation: MediaMutation | null }
  | MediaHttpFailure
  | MediaUnsupported

/** 一覧の 1 件（ルート直下の tree のエントリ。GitHub の Git Trees API のエントリの形） */
export type MediaTreeEntry = GitTreeItem

/**
 * 一覧（ルート直下）の結果。
 * - `empty`: まだ 1 件も添付していない（リポが未作成・コミットが無い・一覧の形が想定外）
 * - `ok`: `truncated` は、同期先の上限で一覧が一部しか返らなかったとき true（黙って切らない。#258）
 */
export type MediaListRemoteResult =
  | { kind: 'ok'; entries: MediaTreeEntry[]; truncated: boolean }
  | { kind: 'empty' }
  | MediaHttpFailure
  | MediaUnsupported

/** 表示のための取得（既定ブランチの内容。URL のブランチのセグメントは使わない。#264） */
export type MediaFileResult =
  | { kind: 'ok'; data: ArrayBuffer }
  | MediaHttpFailure
  | MediaUnsupported

/**
 * 履歴の畳み込み（#250）の結果。
 * - `collapsed`: 履歴を 1 コミットにした
 * - `skipped_head_moved`: 先端が変更のコミットから動いていた（並行の変更）ので、畳まずに止めた
 * - `failed`: 失敗（履歴が残るだけで、次の変更のときにまとめて畳まれる）
 * - `unsupported`: この同期先では畳めない（GitLab。E-1）。呼び出し側は `failed` と同じく先へ進む
 */
export type MediaCollapseResult = 'collapsed' | 'skipped_head_moved' | 'failed' | 'unsupported'

/** アップロードするファイル */
export interface MediaUploadFile {
  /** コミットのメッセージに入れるファイル名（pending のアイテムの名前） */
  fileName: string
  data: ArrayBuffer
}

export interface MediaRemote {
  readonly provider: MediaProvider
  /** 設定のノートのリポに対応するメディアリポのフルパス（`{ノートのリポ}-media`） */
  readonly repoPath: string
  /**
   * このメディアリポ（`repoPath`）のファイルの URL を作る（形式は純粋層の `MediaUrlFormat`）。
   * URL の解析は、URL のホストで同期先を決めるので、ここでなく `media/media-url.ts` の `parseMediaUrl`
   */
  buildUrl(fileName: string): string
  /** メディアリポを確保する（無ければ private で作る）。同じ実行の中で確かめたリポは通信しない */
  ensureRepo(repoPath: string): Promise<MediaEnsureRepoResult>
  /** ファイルがあるか */
  exists(file: MediaFileRef): Promise<MediaExistsResult>
  /** ファイルを置く（既定ブランチへのコミット）。同名が並行して作られていたら成功扱い */
  upload(file: MediaFileRef, content: MediaUploadFile): Promise<MediaMutationResult>
  /** ファイルを消す。`sha` は一覧で得た blob SHA（GitHub の削除に要る） */
  remove(file: MediaFileRef, sha: string): Promise<MediaMutationResult>
  /** ルート直下の一覧 */
  list(repoPath: string): Promise<MediaListRemoteResult>
  /** 表示のための本文 */
  fetchFile(file: MediaFileRef): Promise<MediaFileResult>
  /** 変更のコミットと同じ中身の、親の無いコミット 1 つに履歴を置き換える（#250。best-effort・例外を投げない） */
  collapseHistory(repoPath: string, mutation: MediaMutation): Promise<MediaCollapseResult>
}
