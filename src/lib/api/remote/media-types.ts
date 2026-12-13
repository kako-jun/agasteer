/**
 * メディアの操作の抽象（#383 PR 11a・11b。設計書 gitlab-design.md §1.1 の表の最後の行・§1.7 E-1・E-2・§4.12）
 *
 * メディア添付は、ノートのリポとは別の `{ノートのリポ}-media` に置く。上の層（`api/media.ts` と本体の `api/media/`・
 * `api/media-library.ts`）は、pending キュー・キャッシュ・直列化・errorKind を持ち、
 * 同期先への通信はこの `MediaRemote` だけを通す（`SyncRemote.media`・`createMediaRemote`）。
 * GitHub の応答の形（`default_branch`・`commit.sha`・`tree.sha`・`truncated`）と 409・422 の意味は
 * GitHub 版（`github-media.ts`）の外に出さない。
 *
 * - 通信の例外（ネットワーク・タイムアウトの中断）は投げる。上の層が今と同じ場所で受ける
 *   （受けたときの errorKind とコンソールの記録は上の層が決める）
 * - `unsupported`: この同期先ではできない。今は GitLab の履歴の畳み込みだけ（原理的にできない。E-1）。
 *   上の層は他の操作の `unsupported` も not_configured として受ける（同期先を足すときの口）
 * - 窓口は 2 種類（設計書 §4.12 の (j)）: URL から読んだ置き場に対する `MediaFileRemote`（設定のリポを持たない）と、
 *   設定のノートのリポに対応するメディアリポを持つ `MediaRemote`（`repoPath`・`buildUrl`・容量）
 */

import type { MediaFileRef, MediaProvider } from '../media/media-url'

export type { MediaFileRef, MediaProvider }

/** HTTP ステータスが成功でない */
export interface MediaHttpFailure {
  kind: 'failed'
  httpStatus: number
}

/** この同期先ではできない（GitLab の履歴の畳み込み。E-1） */
export interface MediaUnsupported {
  kind: 'unsupported'
}

/**
 * HTTP は成功したが、応答の中身が想定と違う（HTTP ステータスでは表せない失敗）。今は GitLab の確保だけ:
 * 作成先の namespace を読めない・応答のプロジェクトのパスが置き場と違う。上の層は repo_unavailable（ステータスなし）
 */
export interface MediaUnexpectedResponse {
  kind: 'unexpected'
}

/** メディアリポの確保（無ければ作る） */
export type MediaEnsureRepoResult =
  | { kind: 'ok' }
  | MediaHttpFailure
  | MediaUnexpectedResponse
  | MediaUnsupported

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

/**
 * 一覧の 1 件（ルート直下の tree のエントリ。同期先に依らない形。`media/library` の変換がこれを読む）
 */
export interface MediaTreeEntry {
  /** リポのルートからのパス（メディアはルート直下なのでファイル名） */
  path: string
  /** `blob`（ファイル）・`tree`（ディレクトリ）・`commit`（サブモジュール）など */
  type: string
  /** blob SHA（GitHub の削除に要る。GitLab の削除は使わない） */
  sha: string
  /**
   * バイト数。
   * - 数: 一覧の応答にあった大きさ（GitHub の Trees API）
   * - `null`: この同期先の一覧は大きさを返さない（GitLab の tree。1 件ずつ読むとファイルの数だけ通信が増えるので読まない）
   * - 省略: 返すはずの大きさが無かった（想定外の応答。0 として扱う）
   */
  size?: number | null
}

/**
 * 一覧（ルート直下）の結果。
 * - `empty`: まだ 1 件も添付していない（リポが未作成・コミットが無い・一覧の形が想定外）
 * - `ok`: `truncated` は、同期先の上限で一覧が一部しか返らなかったとき true（黙って切らない。#258）
 */
export type MediaListRemoteResult =
  | { kind: 'ok'; entries: MediaTreeEntry[]; truncated: boolean }
  | { kind: 'empty' }
  | MediaHttpFailure
  /** HTTP は成功したが応答が想定と違う（GitLab の途中のページの形崩れ・API の外を指す `Link`） */
  | MediaUnexpectedResponse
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

/**
 * 置き場（メディアリポのフルパス）を引数で受ける操作。設定のノートのリポを持たないので、URL から読んだ
 * 置き場（`parseMediaUrl`）に対して、設定の同期先と違う同期先の窓口でも食い違いが起きない（§4.12 の (j)）
 */
export interface MediaFileRemote {
  readonly provider: MediaProvider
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

/** 設定のノートのリポに対応するメディアリポを持つ窓口（`SyncRemote.media`・`createMediaRemote(settings)`） */
export interface MediaRemote extends MediaFileRemote {
  /** 設定のノートのリポに対応するメディアリポのフルパス（`{ノートのリポ}-media`） */
  readonly repoPath: string
  /**
   * このメディアリポ（`repoPath`）のファイルの URL を作る（形式は純粋層の `MediaUrlFormat`）。
   * URL の解析は、URL のホストで同期先を決めるので、ここでなく `media/media-url.ts` の `parseMediaUrl`
   */
  buildUrl(fileName: string): string
  /**
   * このメディアリポの容量の目安（バイト）。設定画面の説明（E-1）に出す。GitLab は
   * `GET /projects/:id?statistics=true` の `statistics.repository_size`（遅れて更新される）。
   * 読めない・この同期先では出さない（GitHub）は null。例外を投げない
   */
  readRepositorySize(): Promise<number | null>
}
