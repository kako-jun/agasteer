import type { Note, Leaf, Settings, Metadata, StaleCheckResult } from '../types'
import { pushAllWithTreeAPI, pullFromGitHub, fetchRemoteHeadSha } from './github'
import type { PullOptions, RateLimitInfo } from './github'
import type { PushProgressCallback } from '../sync/push-stages'
import { STALE_REF_LAG_BUDGET_MS, STALE_REF_LAG_POLL_INTERVAL_MS } from '../sync/constants'
import { resolveStaleRefLag, type RefLagDeps } from '../sync/stale-ref-lag'
import { recordDiag } from '../diagnostics/record'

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
/**
 * #316: ref 追従遅れの再確認に使う文脈と差し替え口。
 * `lag` は由来が Push 成功のときだけ呼び出し側（executeStaleCheck）が渡す。
 * `deps` はテスト用の差し替え（通常は実リモート・実時計を使う）。
 */
export interface CheckStaleStatusOptions {
  lag?: {
    /** 自分の Push 成功 SHA（= lastKnownCommitSha と一致していること） */
    pushSha: string
    /** Push 開始時に読んだ親 SHA（既知列） */
    pushParentSha: string | null
    /** 再確認の総予算の差し替え（テスト用。通常は STALE_REF_LAG_BUDGET_MS） */
    budgetMs?: number
    /** 読み直し間隔の差し替え（テスト用） */
    pollIntervalMs?: number
    signal?: AbortSignal
  }
  /** 打ち切り。初回 HEAD 取得と再確認の全 fetch に貫通させる（#316） */
  signal?: AbortSignal
  /** 遅れ候補と判定し、再確認（コミット取得・ポーリング）に入る直前に 1 回だけ呼ぶ（進行表示用） */
  onLagRecheck?: () => void
  deps?: Partial<RefLagDeps>
}

export async function checkStaleStatus(
  settings: Settings,
  lastKnownCommitSha: string | null,
  options?: CheckStaleStatusOptions
): Promise<StaleCheckResult> {
  const result = await fetchRemoteHeadSha(settings, options?.signal ?? options?.lag?.signal)

  switch (result.status) {
    case 'success':
      if (lastKnownCommitSha && result.commitSha !== lastKnownCommitSha) {
        // #316: リモートが自分の Push 成功 SHA より古く見える場合は、競合と即断せず
        // ref の追従遅れ候補として再確認する（由来が Push 成功のときだけ渡される）
        if (options?.lag && options.lag.pushSha === lastKnownCommitSha) {
          const lagResult = await resolveLag(settings, result.commitSha, options)
          if (lagResult === 'up_to_date') return { status: 'up_to_date' }
          if (lagResult === 'unresolved') {
            // 上限を超えてもリモート状態を確認できない。競合ダイアログや上書きへ
            // 進まず、check_failed として安全に中止する（Push は中止、定期チェックは現状維持）
            return {
              status: 'check_failed',
              reason: {
                status: 'network_error',
                error: new Error('stale ref lag unresolved within budget (#316)'),
              },
            }
          }
          if (lagResult !== null) {
            // ポーリング中に別の未知コミットへ進んでいた → その SHA で従来の stale
            return {
              status: 'stale',
              remoteCommitSha: lagResult,
              localCommitSha: lastKnownCommitSha,
            }
          }
          // lagResult === null: 遅れ候補ではない → 従来の stale へ
        }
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

/**
 * #316: 遅れ候補の再確認を実行する。
 * @returns 'up_to_date'（確認できたので続行）/ 'unresolved'（上限超過。安全に中止）/
 *   進んでいた先の SHA（従来の stale）/ null（遅れ候補ではない。従来の stale）
 */
async function resolveLag(
  settings: Settings,
  remoteSha: string,
  options: CheckStaleStatusOptions
): Promise<'up_to_date' | 'unresolved' | string | null> {
  const lag = options.lag!
  // 遅れ候補（リモートが Push 成功 SHA の親に一致）のときだけ、再確認に入る前に
  // 呼び出し側へ知らせる。手動 Push の進行表示（再確認中＋キャンセル）はこれを受けた側が出す。
  // 候補でない・既に追いついている場合は再確認自体が走らないため知らせない
  if (lag.pushParentSha !== null && remoteSha === lag.pushParentSha) {
    options.onLagRecheck?.()
  }
  const deps: RefLagDeps = {
    fetchHeadSha:
      options.deps?.fetchHeadSha ??
      (async (signal?: AbortSignal) => {
        const head = await fetchRemoteHeadSha(settings, signal)
        return head.status === 'success' ? head.commitSha : null
      }),
    fetchCommitInfo:
      options.deps?.fetchCommitInfo ??
      (async (sha: string, signal?: AbortSignal) => {
        try {
          // 遅れ候補のときだけ使う別経路。sync.ts は広く import されるため、
          // リモート実装一式は静的 import せず、必要になった時点で読み込む
          const { createSyncRemote } = await import('./remote')
          const info = await createSyncRemote(settings).getCommitInfo(
            sha,
            signal ? { signal } : undefined
          )
          return info.kind === 'ok'
            ? { kind: 'ok' as const, parentSha: info.parentSha }
            : { kind: 'failed' as const }
        } catch {
          return { kind: 'failed' as const }
        }
      }),
    budgetMs: options.deps?.budgetMs ?? lag.budgetMs ?? STALE_REF_LAG_BUDGET_MS,
    pollIntervalMs:
      options.deps?.pollIntervalMs ?? lag.pollIntervalMs ?? STALE_REF_LAG_POLL_INTERVAL_MS,
    sleep:
      options.deps?.sleep ??
      ((ms: number, signal?: AbortSignal) =>
        // 打ち切られたら間隔の途中でも即座に戻る（キャンセルが次の読み直しまで遅れないように）
        new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve()
            return
          }
          const timer = setTimeout(done, ms)
          function done() {
            clearTimeout(timer)
            signal?.removeEventListener('abort', done)
            resolve()
          }
          signal?.addEventListener('abort', done, { once: true })
        })),
    now: options.deps?.now ?? (() => Date.now()),
    signal: options.deps?.signal ?? options.signal ?? lag.signal,
  }
  const outcome = await resolveStaleRefLag({
    remoteSha,
    pushSha: lag.pushSha,
    pushParentSha: lag.pushParentSha,
    deps,
  })
  if (outcome.kind === 'not-candidate') return null
  recordDiag('stale-ref-lag', {
    outcome: outcome.kind,
    remoteSha,
    localSha: lag.pushSha,
  })
  switch (outcome.kind) {
    case 'confirmed-commit':
    case 'caught-up':
      return 'up_to_date'
    case 'advanced':
      return outcome.remoteSha
    case 'unresolved':
      return 'unresolved'
  }
}
