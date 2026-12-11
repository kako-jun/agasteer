/**
 * 同期先（リモート）の抽象（#360 PR 5・#377）
 *
 * `SyncRemote` は、同期の上の層（Push・Pull・スナップショット・stale 判定・診断）が
 * 呼ぶ唯一の窓口。「リクエストを組み立てて fetch し、応答を解釈する」手順はこの中に閉じ、
 * 上の層には、同期先に依らない形（コミット SHA・tree のエントリ・blob のバイト列・失敗の種類）
 * だけを返す。GitHub の応答の形（`object.sha`・`tree.sha`・`truncated`・`x-ratelimit`）は
 * GitHub 版（`github-remote.ts`）の外に出さない。
 *
 * E コードと i18n キーは、ここでは決めない。上の層が「段階 × 失敗の種類」から選ぶ
 * （同じ段階では同じ番号。設計書 gitlab-design.md §1.3）。
 */

import type { RateLimitInfo } from '../github/rate-limit'
import type { TreeItem } from '../github/push-tree'

/** リクエストごとの追加指定（今の `RequestExtras` と同じ意味。呼び出し側がそのまま渡す） */
export interface RemoteRequestOptions {
  cache?: RequestCache
  /** 打ち切り（競合比較の時間上限など） */
  signal?: AbortSignal
  /**
   * Push の手順の中の読み取り。GitHub 版は、Push が従来使っていた共有ヘッダ
   * （GET にも Content-Type を付ける）で送る。リクエストの形は同期先の実装が決める
   */
  duringPush?: boolean
}

/**
 * 失敗の正規化。GitHub の応答の形に依存しない。
 * - `http`: HTTP ステータスが成功でない。レート制限と判定できたときだけ `rateLimitInfo` が付く
 *   （同じステータスでも、制限の判定は同期先ごとに違うため、判定は各実装の中で行う）
 * - `truncated`: tree が大きすぎて全件を読めなかった
 * - `malformed`: 応答は返ったが、必要な値を取り出せなかった（本文が壊れている）
 * - `treeMissing`: コミットの tree が読めず、空 tree でもない
 */
export type RemoteFailure =
  | { kind: 'http'; httpStatus: number; rateLimitInfo?: RateLimitInfo }
  | { kind: 'truncated' }
  | { kind: 'malformed'; httpStatus?: number }
  | { kind: 'treeMissing'; httpStatus: number }

/** 失敗がレート制限か */
export function isRateLimitedFailure(
  failure: RemoteFailure
): failure is { kind: 'http'; httpStatus: number; rateLimitInfo: RateLimitInfo } {
  return failure.kind === 'http' && failure.rateLimitInfo !== undefined
}

/** tree のエントリ（ファイルとディレクトリを区別するための `type` を持つ） */
export interface RemoteTreeEntry {
  path: string
  mode: string
  type: string
  sha: string
}

export interface RepoInfo {
  /** 同期先ブランチ（既定ブランチ。契約テストの上書きがあればそれ） */
  branch: string
}

export type RepoInfoResult =
  | ({ kind: 'ok' } & RepoInfo)
  | { kind: 'failed'; failure: RemoteFailure }

export type HeadResult =
  | { kind: 'ok'; commitSha: string }
  /** ブランチがまだ無い（空リポジトリ） */
  | { kind: 'empty' }
  | { kind: 'failed'; failure: RemoteFailure }

/**
 * tree の読み方の指定。GitHub は手順が 3 通りあり、リクエストの順序を変えないために呼び出し側が選ぶ。
 * tree SHA の無い同期先は、これらを無視してよい
 * - `route: 'direct'`: コミット SHA で tree を直接読む（Pull）。404/409 のときだけコミットを読んで空 tree か確かめる
 * - `route: 'via-commit'`: コミットを読んで tree SHA を得てから tree を読む（Push・競合比較）。
 *   `knownTreeSha` があればコミットを読まない（空リポの初期化で得た値）
 * - `emptyTree: 'skip'`: tree SHA が空 tree なら読まずに `empty`（Push）。`'read'`: 空 tree も読む（競合比較）
 */
export interface ReadTreeOptions extends RemoteRequestOptions {
  route: 'direct' | 'via-commit'
  emptyTree?: 'skip' | 'read'
  knownTreeSha?: string
}

export type ReadTreeResult =
  | {
      kind: 'ready'
      /** tree が応答に無かったとき null */
      entries: RemoteTreeEntry[] | null
      httpStatus: number
    }
  /** 正当な空（全ファイルを削除したコミット） */
  | { kind: 'empty' }
  | { kind: 'failed'; stage: 'commit' | 'tree'; failure: RemoteFailure }

export type ReadBlobResult =
  | { kind: 'ok'; bytes: Uint8Array }
  | { kind: 'failed'; failure: RemoteFailure }

export type ReadFileResult =
  | { kind: 'ok'; text: string }
  | { kind: 'failed'; failure: RemoteFailure }

export type CommitInfoResult =
  | { kind: 'ok'; parentSha: string | null; committedAt: string | undefined }
  | { kind: 'failed'; failure: RemoteFailure }

export type InitEmptyRepoResult =
  | {
      kind: 'ok'
      commitSha: string
      /** 初期コミットの tree SHA。続く `readTree`（via-commit）に渡す（GitHub のみ） */
      treeSha: string
    }
  | { kind: 'failed'; failure: RemoteFailure }

export type CheckConnectionResult =
  | { kind: 'ok' }
  | { kind: 'failed'; stage: 'user' | 'repo'; failure: RemoteFailure }

/** Push の進捗の段階（`sync/push-stages.ts` の段階番号への対応は呼び出し側が持つ） */
export type CommitStage = 'upload' | 'commit' | 'finalize'

/**
 * Push の本体への入力。
 * - `baseCommitSha`: Push 開始時に読んだ先端。null は空リポジトリ（親なしの最初のコミット）
 * - `entries`: 目標のファイル集合（blob のみ）。`sha` があれば既存の blob の再利用、`content` があれば新しい内容。
 *   GitHub 版は全件をそのまま送って tree を作り直す。順序は意味を持つ（応答の tree の順序に影響しないが、通信を変えない）
 * - `startedAt`: Push の開始時刻（再送してよいかの判定に使う）
 */
export interface CommitTreePlan {
  branch: string
  baseCommitSha: string | null
  entries: TreeItem[]
  startedAt: number
  onStage?: (stage: CommitStage) => void
}

export type CommitTreeResult =
  | { kind: 'ok'; commitSha: string }
  | {
      kind: 'failed'
      stage: 'tree' | 'commit' | 'ref'
      failure: RemoteFailure
      /** 先端の更新が非 fast-forward で拒否された＝同時 Push で他の端末が先に着地した（#387） */
      raced?: true
    }

export interface VerifyHeadResult {
  httpStatus: number
  /** 読み直した先端。読めなければ null */
  refSha: string | null
}

export interface SyncRemote {
  readonly id: 'github'

  /** リポジトリ情報（同期先ブランチ） */
  getRepoInfo(options?: RemoteRequestOptions): Promise<RepoInfoResult>
  /** ブランチの先端 */
  getHead(branch: string, options?: RemoteRequestOptions): Promise<HeadResult>
  /** コミットの tree を全件読む。全件読めたときだけ ready */
  readTree(commitSha: string, options: ReadTreeOptions): Promise<ReadTreeResult>
  /** blob の元のバイト列（UTF-8 変換なし） */
  readBlob(blobSha: string, options?: RemoteRequestOptions): Promise<ReadBlobResult>
  /**
   * コミットを固定して、ファイルの本文を読む（Pull のリーフ・アーカイブ）。
   * `file.sha`（tree の blob SHA）は GitHub 版では使わない（path と commit で読む）。
   * blob SHA で読む同期先（GitLab）のために渡す
   */
  readFileAtCommit(
    commitSha: string,
    file: { path: string; sha: string },
    options?: RemoteRequestOptions
  ): Promise<ReadFileResult>
  /** ブランチ先端のファイルの本文を読む（pushCount 用の metadata.json） */
  readFileAtHead(path: string): Promise<ReadFileResult>
  /** コミットの親と日時（stale 診断用） */
  getCommitInfo(commitSha: string, options?: RemoteRequestOptions): Promise<CommitInfoResult>
  /** 空リポジトリを Git オブジェクトの API が使える状態にする最初のコミット（GitHub のみ必要） */
  initEmptyRepo(): Promise<InitEmptyRepoResult>
  /** Push の本体（目標の tree を作り、コミットし、先端を進める） */
  commitTree(plan: CommitTreePlan): Promise<CommitTreeResult>
  /** Push 直後に先端を読み直す（記録専用。失敗しても Push の成否に影響しない） */
  verifyHead(branch: string): Promise<VerifyHeadResult>
  /** 接続テスト（認証 → リポジトリ参照） */
  checkConnection(options?: RemoteRequestOptions): Promise<CheckConnectionResult>
}
