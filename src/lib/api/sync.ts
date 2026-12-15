import type { Note, Leaf, Settings, Metadata, StaleCheckResult } from '../types'
import { pushAllWithTreeAPI, pullFromGitHub, fetchRemoteHeadSha } from './github'
import type { PullOptions, RateLimitInfo } from './github'
import type { PushProgressCallback } from '../sync/push-stages'

export type { PullOptions, PullPriority, LeafSkeleton, RateLimitInfo } from './github'
export type { StaleCheckResult } from '../types'

/**
 * Push操作の結果
 */
export interface PushResult {
  success: boolean
  message: string
  variant: 'success' | 'error'
  rateLimitInfo?: RateLimitInfo
  /** エラー発生箇所を特定するための一意コード（例: E-1001） */
  errorCode?: string
  /** HTTPレスポンスのステータスコード（レスポンスが取得できた場合のみ） */
  httpStatus?: number
  /** 変更されたホームリーフの数（コンテンツ変更のみカウント） */
  changedLeafCount?: number
  /** 変更されたアーカイブリーフの数（コンテンツ変更のみカウント） */
  changedArchiveLeafCount?: number
  /** メタデータのみ変更されたか（リーフ変更なしでメタデータ変更あり） */
  metadataOnlyChanged?: boolean
  /** Push成功時のcommit SHA（stale検出用） */
  commitSha?: string
  /** Push開始時に読んだ親コミット SHA（診断ログ用、#317） */
  parentSha?: string
  /** #387: 同時 Push で他の端末が先に着地した（非 fast-forward）。取得し直して再マージする競合 */
  raced?: boolean
}

/**
 * Pull操作の結果
 */
export interface PullResult {
  success: boolean
  message: string
  variant: 'success' | 'error'
  /** リモートの metadata.json が壊れていて、手元の構造を引き継いだ（#394）。起きたときだけ付く */
  metadataRepaired?: true
  notes: Note[]
  leaves: Leaf[]
  metadata: Metadata
  rateLimitInfo?: RateLimitInfo
  /** エラー発生箇所を特定するための一意コード（例: E-2001） */
  errorCode?: string
  /** HTTPレスポンスのステータスコード（レスポンスが取得できた場合のみ） */
  httpStatus?: number
  /** Pull成功時のcommit SHA（stale検出用） */
  commitSha?: string
  /** Home と同じコミットから読んだアーカイブ（PullOptions.archive を渡したときだけ。#332 D） */
  archive?: { notes: Note[]; leaves: Leaf[]; metadata: Metadata }
}

/**
 * Push操作のオプション
 */
export interface ExecutePushOptions {
  leaves: Leaf[]
  notes: Note[]
  settings: Settings
  isOperationsLocked: boolean
  localMetadata?: Metadata
  /** アーカイブのリーフ（ロード済みの場合のみ） */
  archiveLeaves?: Leaf[]
  /** アーカイブのノート（ロード済みの場合のみ） */
  archiveNotes?: Note[]
  /** アーカイブのメタデータ（ロード済みの場合のみ） */
  archiveMetadata?: Metadata
  /** アーカイブがロード済みかどうか */
  isArchiveLoaded?: boolean
  /** Push 進捗通知（#238）。残りステージ数（5→1）を各ステージ開始時に通知 */
  onProgress?: PushProgressCallback
  /** 打ち切り（#433）。そのまま pushAllWithTreeAPI へ渡す（読み取りの段階だけに効く） */
  signal?: AbortSignal
  /** 着地の手順（commitTree）に入る直前に呼ぶ（#433）。そのまま pushAllWithTreeAPI へ渡す */
  onLandingStart?: () => void
}

/**
 * 全リーフをGitHubにPush（Git Tree APIを使用）
 *
 * Git Tree APIにより、1コミットで全変更を反映：
 * - リネーム・削除されたファイルも正しく処理
 * - APIリクエスト数を最小化（約6回）
 * - IndexedDBには一切触らない（メモリ上のみで処理）
 *
 * @param options - Push操作のオプション
 * @returns Push結果
 */
export async function executePush(options: ExecutePushOptions): Promise<PushResult> {
  const {
    leaves,
    notes,
    settings,
    isOperationsLocked,
    localMetadata,
    archiveLeaves,
    archiveNotes,
    archiveMetadata,
    isArchiveLoaded,
    onProgress,
    signal,
    onLandingStart,
  } = options

  // 操作ロック中はエラー
  if (isOperationsLocked) {
    return {
      success: false,
      message: 'toast.pushFailed',
      variant: 'error',
      errorCode: 'E-5001',
    }
  }

  // リーフが空の場合はエラー
  if (leaves.length === 0) {
    return {
      success: false,
      message: 'toast.noLeaves',
      variant: 'error',
      errorCode: 'E-5002',
    }
  }

  // Git Tree APIで一括Push（アーカイブデータも含む）
  const result = await pushAllWithTreeAPI({
    leaves,
    notes,
    settings,
    localMetadata,
    archiveLeaves,
    archiveNotes,
    archiveMetadata,
    isArchiveLoaded,
    onProgress,
    signal,
    onLandingStart,
  })

  return {
    success: result.success,
    message: result.message,
    variant: result.success ? 'success' : 'error',
    rateLimitInfo: result.rateLimitInfo,
    errorCode: result.errorCode,
    httpStatus: result.httpStatus,
    changedLeafCount: result.changedLeafCount,
    changedArchiveLeafCount: result.changedArchiveLeafCount,
    metadataOnlyChanged: result.metadataOnlyChanged,
    commitSha: result.commitSha,
    parentSha: result.parentSha,
    raced: result.raced,
  }
}

/**
 * GitHubから全データをPull
 *
 * 重要: GitHubが唯一の真実の情報源（Single Source of Truth）
 * IndexedDBは単なるキャッシュであり、Pull成功時に全削除→全作成される
 *
 * @param settings - GitHub設定
 * @param options - Pull時のオプション（優先度、コールバック）
 * @returns Pull結果
 */
export async function executePull(settings: Settings, options?: PullOptions): Promise<PullResult> {
  const result = await pullFromGitHub(settings, options)

  if (result.success) {
    return {
      success: true,
      message: result.message,
      variant: 'success',
      notes: result.notes,
      leaves: result.leaves,
      metadata: result.metadata,
      commitSha: result.commitSha,
      archive: result.archive,
      ...(result.metadataRepaired ? { metadataRepaired: true as const } : {}),
    }
  } else {
    return {
      success: false,
      message: result.message,
      variant: 'error',
      notes: [],
      leaves: [],
      metadata: result.metadata,
      rateLimitInfo: result.rateLimitInfo,
      errorCode: result.errorCode,
      httpStatus: result.httpStatus,
    }
  }
}

/**
 * Stale編集かどうかを判定（commit SHA比較方式）
 *
 * ## Stale（ステイル）とは
 * 「Stale = 古くなった」状態を指す。
 * 例: PCでPull→スマホで編集してPush→PCで編集を続行
 * この時、PCのローカルデータはリモートより古い（Stale）状態。
 *
 * ## 判定ロジック
 * リモートのHEAD commit SHA !== ローカルのlastKnownCommitSha → Stale
 * pushCountではなくcommit SHAで比較することで、直接git pushも検出可能。
 *
 * ## 戻り値の状態
 * - stale: リモートに新しい変更あり（Push前にPullが必要）
 * - up_to_date: 最新状態（Pushして良い）。リモートが空のときもここ（最初のPushが通る）
 *   一度も同期していない（lastKnownCommitShaがnull）のにリモートに中身があるときは
 *   stale（localCommitSha: null）。Pushの前にまずPullする（#360 T38）
 * - check_failed: チェック失敗（設定不正、認証エラー、ネットワークエラー等）
 *
 * @param settings - GitHub設定
 * @param lastKnownCommitSha - 最後に同期した時点のcommit SHA（一度も同期していなければnull）
 * @returns StaleCheckResult - 明確な状態を持つ結果オブジェクト
 */
export async function checkStaleStatus(
  settings: Settings,
  lastKnownCommitSha: string | null
): Promise<StaleCheckResult> {
  const result = await fetchRemoteHeadSha(settings)

  switch (result.status) {
    case 'success':
      if (lastKnownCommitSha && result.commitSha !== lastKnownCommitSha) {
        return {
          status: 'stale',
          remoteCommitSha: result.commitSha,
          localCommitSha: lastKnownCommitSha,
        }
      }
      if (!lastKnownCommitSha) {
        // #360 T38: まだ一度も同期していない（SHA が null・空文字）のにリモートに中身がある。
        // up_to_date にすると、中身を見ないまま Push して他の端末の変更を消しかねない。
        // stale にして、まず Pull（または空を基準にした自動マージ）を通す。
        // リモートが空（empty_repository）の最初の Push は下の分岐で今までどおり通る
        return { status: 'stale', remoteCommitSha: result.commitSha, localCommitSha: null }
      }
      return { status: 'up_to_date' }

    case 'empty_repository':
      // 空リポジトリ = まだ誰もPushしていない → 最新状態として扱う
      return { status: 'up_to_date' }

    case 'settings_invalid':
    case 'auth_error':
    case 'network_error':
      // チェック失敗 - 理由を添えて返す
      return { status: 'check_failed', reason: result }
  }
}
