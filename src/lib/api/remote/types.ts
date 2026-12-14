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
import type { MediaRemote } from './media-types'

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
 * 失敗の正規化。同期先の応答の形に依存しない。
 * - `http`: HTTP ステータスが成功でない。レート制限と判定できたときだけ `rateLimitInfo` が付く
 *   （同じステータスでも、制限の判定は同期先ごとに違うため、判定は各実装の中で行う）。
 *   `insufficientScope` は、トークンの権限が足りない 403（GitLab の細粒度トークンの
 *   `insufficient_granular_scope`）のときだけ付く。権限名は取り出さない（kako-jun 決定 2026-12-11）。
 *   `protectedBranch` は、Push が保護ブランチで拒否されたとき（GitLab。`commitTree` の段階 `ref` だけ。#384）
 * - `truncated`: tree が大きすぎて全件を読めなかった
 * - `malformed`: 応答は返ったが、必要な値を取り出せなかった（本文が壊れている）。Push の送る前の検査で
 *   止めたとき（GitLab。何も送っていない）もこの形で、`duplicatePath` は、名前の置き換えで 2 つのファイルが
 *   同じパスになったとき（#372 の `sanitizePathPart`。診断 `duplicate-path`）だけ付く（#384）
 * - `treeMissing`: コミットの tree が読めず、空 tree でもない
 * - `headMoved`: Push の送信の直前にブランチの先端を読み直したら、Push の開始時（H0）から動いていた。
 *   何も送っていない。`commitTree` が `raced: true` と一緒にだけ返す（GitLab。設計書 §1.2）
 */
export type RemoteFailure =
  | {
      kind: 'http'
      httpStatus: number
      rateLimitInfo?: RateLimitInfo
      insufficientScope?: true
      protectedBranch?: true
    }
  | { kind: 'truncated' }
  | { kind: 'malformed'; httpStatus?: number; duplicatePath?: true }
  | { kind: 'treeMissing'; httpStatus: number }
  | { kind: 'headMoved' }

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
  /**
   * リポジトリが空か（コミットが 1 つも無い）。GitLab は `GET /projects/:id` の `empty_repo` で決める
   * （設計書 §1.4）。GitHub は ref の 404/409 で知る（`getHead` が `empty` を返す）ので、付けない
   */
  isEmpty?: boolean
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
 * tree を何のために読むか。同期先は、目的ごとに通信の手順を選んでよい
 * （GitHub は目的ごとに手順が違い、既存の通信の順序を変えないために区別する。GitLab は区別しない）。
 * - `pull`: Pull の基準コミットの tree
 * - `push`: Push が保持するファイルを知るための tree。保持するファイルが無い（空 tree）なら読まない
 * - `compare`: 競合比較（スナップショット）の tree。空 tree も読む
 */
export type ReadTreePurpose = 'pull' | 'push' | 'compare'

export interface ReadTreeOptions extends RemoteRequestOptions {
  purpose: ReadTreePurpose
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

/**
 * まとめて読む本文の範囲（#382）。GitLab のまとめ取り（アーカイブ）の `path` に当たる。
 * - `notes`: `.agasteer/notes`（Home のリーフ）
 * - `archive`: `.agasteer/archive`（アーカイブのリーフ）
 */
export type BlobScope = 'notes' | 'archive'

/** 1 つのコミットから、本文をまとめて読む指定（#382） */
export interface BlobBatchRequest {
  /** 本文を読むコミット（tree を読んだのと同じコミット） */
  commitSha: string
  scope: BlobScope
  /**
   * これから取る本文（tree の path と blob SHA）。手元のキャッシュで省くものは含めない。
   * GitLab は件数でまとめ取りにするかを決める。GitHub は使わない
   */
  files: { path: string; sha: string }[]
  /**
   * 1 件ずつの取得の 429 で、1 回だけ 60 秒待って取り直すか（GitLab。省略は true）。
   * 競合比較のスナップショットは false: 比較には 20 秒の時間上限（`MERGE_COMPARE_TIMEOUT_MS`）があり、
   * 60 秒待つと必ず打ち切り（`timeout`）に負けるので、待たずにレート制限の失敗（`rateLimited`）を返す。
   * まとめ取り（件数で決める）はこの値に関係なく行う。GitHub は待たないので使わない
   */
  waitOnRateLimit?: boolean
}

/**
 * `openBlobBatch` の結果。本文の取得はこの 2 つを通す（#382）。
 * - GitHub: `readText` は `readFileAtCommit`、`readBytes` は `readBlob` をそのまま呼ぶ（通信は今と同じ）
 * - GitLab: まとめ取りで読めて blob SHA が一致したものは通信せずに返し、残りは 1 件ずつ raw blob を読む。
 *   429 を受けたら、この窓口（1 つの `SyncRemote`）の中で 1 回だけ 60 秒待って取り直す
 *   （`waitOnRateLimit: false` なら待たずに失敗を返す）
 */
export interface BlobBatch {
  /** 本文をテキストで（Pull のリーフ・アーカイブ） */
  readText(file: { path: string; sha: string }): Promise<ReadFileResult>
  /** 元のバイト列で（競合比較のスナップショット） */
  readBytes(file: { path: string; sha: string }): Promise<ReadBlobResult>
}

export type CommitInfoResult =
  | { kind: 'ok'; parentSha: string | null; committedAt: string | undefined }
  | { kind: 'failed'; failure: RemoteFailure }

/**
 * 空リポジトリの初期化の結果。
 * - `ok`: 初期コミットを作った（GitHub。Contents API でルートの `.gitkeep` を置く）
 * - `deferred`: 初期コミットは作らない。続く `commitTree` の 1 コミットが全部を作る（GitLab。設計書 §1.4）。
 *   呼び出し側は基準コミットを null とし、tree を読まず、GitHub の初期化が置くルートの `.gitkeep` を目標に足す
 *   （できあがるファイルの集合を GitHub と同じにする）
 */
export type InitEmptyRepoResult =
  | { kind: 'ok'; commitSha: string }
  | { kind: 'deferred' }
  | { kind: 'failed'; failure: RemoteFailure }

/**
 * 接続テストの結果。`stage: 'user'` は認証の確認（GitHub は `GET /user`。GitLab は `GET /projects/:id` が 401 のとき）、
 * `stage: 'repo'` はリポジトリの参照の確認（GitLab はプロジェクトの読み取りとツリー 1 回）
 */
export type CheckConnectionResult =
  | { kind: 'ok' }
  | {
      kind: 'failed'
      stage: 'user' | 'repo'
      failure: RemoteFailure
      /**
       * GitLab だけ: プロジェクトは読めたあとの、ツリーの読み取りで失敗した（stage は 'repo' のまま）。
       * この段階の 404 はプロジェクトの有無を意味しないので、文言を分ける（設計書 §4.14）
       */
      step?: 'tree'
    }

/** Push の進捗の段階（`sync/push-stages.ts` の段階番号への対応は呼び出し側が持つ） */
export type CommitStage = 'upload' | 'commit' | 'finalize'

/**
 * Push の本体への入力。
 * - `baseCommitSha`: Push 開始時に読んだ先端。null は空リポジトリ（親なしの最初のコミット）
 * - `entries`: 目標のファイル集合（blob のみ）。`sha` があれば既存の blob の再利用、`content` があれば新しい内容。
 *   GitHub 版は、これと `baseEntries` から `base_tree` ＋差分を作って送る（#426。差分にできないときは全件をそのまま送る）。
 *   順序は意味を持つ（応答の tree の順序に影響しないが、送る差分の並びは目標の並びのまま＝通信ゴールデンが固定する）
 * - `baseEntries`: `baseCommitSha` の tree の全件（`readTree` の結果。空 tree・空リポジトリは空配列）。
 *   差分の actions を出す同期先（GitLab）が使う。GitHub は、`base_tree` と同じ読み取りの一覧を自分で持つので使わない（#426）
 * - `startedAt`: Push の開始時刻（再送してよいかの判定に使う）
 */
export interface CommitTreePlan {
  branch: string
  baseCommitSha: string | null
  baseEntries?: RemoteTreeEntry[]
  entries: TreeItem[]
  startedAt: number
  onStage?: (stage: CommitStage) => void
}

export type CommitTreeResult =
  | {
      kind: 'ok'
      commitSha: string
      /**
       * できたコミットの親（応答から読んだ値。親なしは null）。送信の直前に先端が `baseCommitSha` だと
       * 確かめても、読み直しから送信までの間に他端末が進めうる同期先（GitLab）では、これが
       * `baseCommitSha` と違えば成功扱いにしない（設計書 §1.2）。GitHub は fast-forward のみなので `baseCommitSha`
       */
      parentSha: string | null
    }
  | {
      kind: 'failed'
      /**
       * 失敗した段階（呼び出し側が E コードを選ぶ）。`head` は GitLab だけで、送る直前の先端の読み直し
       * （GitHub の HEAD の取得と同じ写像。E-1005・429 は E-1003）。GitHub は `head` を返さない
       */
      stage: 'tree' | 'commit' | 'ref' | 'head'
      failure: RemoteFailure
      /**
       * 同時 Push で他の端末が先に着地した（#387）。GitHub は先端の更新が非 fast-forward で拒否されたとき。
       * GitLab は、送る直前の読み直しで先端が動いていた（`headMoved`。何も送っていない）か、
       * 送ったコミットが同時 Push で拒否された（400。§1.2・C14・C22）とき
       */
      raced?: true
    }

export interface VerifyHeadResult {
  httpStatus: number
  /** 読み直した先端。読めなければ null */
  refSha: string | null
}

export interface SyncRemote {
  readonly id: 'github' | 'gitlab'
  /**
   * メディア添付（`{ノートのリポ}-media`）の操作（#383 PR 11a。型は `media-types.ts`）。
   * メディアの URL は、URL のホストで同期先を決めるので、URL から始まる操作は `createMediaRemote` で選ぶ
   */
  readonly media: MediaRemote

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
  /**
   * 1 つのコミットの本文をまとめて読む窓口を開く（Pull のリーフ・アーカイブ・スナップショット。#382）。
   * GitHub 版は通信しない（返す窓口が、今の 1 件ずつの読み取りをそのまま呼ぶ）。GitLab 版は、取る本文が
   * 多いときにまとめ取り（アーカイブ）を 1 回読み、429 の待ちを持つ。`options` は個々の取得にも使う
   */
  openBlobBatch(request: BlobBatchRequest, options?: RemoteRequestOptions): Promise<BlobBatch>
  /** ブランチ先端のファイルの本文を読む（pushCount 用の metadata.json） */
  readFileAtHead(path: string): Promise<ReadFileResult>
  /** コミットの親と日時（stale 診断用） */
  getCommitInfo(commitSha: string, options?: RemoteRequestOptions): Promise<CommitInfoResult>
  /**
   * 空リポジトリを Git オブジェクトの API が使える状態にする最初のコミット（GitHub のみ必要）。
   * 続く `readTree`（`push`）が初期コミットの tree を使えるよう、GitHub 版は内部で覚える。
   * GitLab は初期コミットを作らず `deferred` を返す（最初の `commitTree` が全部を作る）
   */
  initEmptyRepo(): Promise<InitEmptyRepoResult>
  /** Push の本体（目標の tree を作り、コミットし、先端を進める） */
  commitTree(plan: CommitTreePlan): Promise<CommitTreeResult>
  /** Push 直後に先端を読み直す（記録専用。失敗しても Push の成否に影響しない） */
  verifyHead(branch: string): Promise<VerifyHeadResult>
  /** 接続テスト（認証 → リポジトリ参照） */
  checkConnection(options?: RemoteRequestOptions): Promise<CheckConnectionResult>
  /**
   * トークン自身の有効期限（`YYYY-MM-DD`）。GitLab だけが持つ（GitHub 版には無い）。接続テストが成功したあとに
   * 1 回だけ呼び、読めたときだけ画面に出す（設計書 §1.9・§3.3。#384 PR 12b）。読めない・期限が無い・
   * 失敗・例外はすべて null（接続テストの結果を変えない）
   */
  readTokenExpiry?(options?: RemoteRequestOptions): Promise<string | null>
}
