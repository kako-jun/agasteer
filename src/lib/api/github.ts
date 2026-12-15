/**
 * GitHub API統合
 * GitHubへのファイル保存とSHA取得を担当
 */

import type {
  Leaf,
  Note,
  Settings,
  Metadata,
  FetchPushCountResult,
  FetchHeadShaResult,
  HeadShaStage,
} from '../types'

// ============================================
// 純粋層（github/ 配下へ分離・Phase 1）
// ロジック不変・公開 API 維持のため re-export する
// ============================================

import {
  NOTES_PATH,
  NOTES_METADATA_PATH,
  ARCHIVE_PATH,
  ARCHIVE_METADATA_PATH,
  getBasePath,
  getMetadataPath,
  buildPath,
} from './github/paths'
import { parseRateLimitResponse, type RateLimitInfo } from './github/rate-limit'
import { calculateGitBlobSha, calculateGitBlobShaFromBytes } from './github/sha'
import { recordRefVerification } from '../diagnostics/ref-verify'
import { encodeContent } from './github/encoding'
import { runWithConcurrency, validateGitHubSettings } from './github/http'
import {
  GithubRemote,
  createSyncRemote,
  isRateLimitedFailure,
  type CommitStage,
  type ReadTreeResult,
  type RemoteFailure,
  type RemoteTreeEntry,
} from './remote'
import { normalizeMetadata, normalizePulledMetadata, detectChanges } from './github/metadata'
import { buildPushMetadata, buildTreeItems } from './github/push-tree'
import { buildLeafFromTarget, buildWorldStructure, getLeafPriority } from './github/pull-map'
import { carryOverLocalMetadata, type LocalStructure } from './github/pull-carry'
import {
  prepareArchiveRead,
  emptyArchiveContent,
  type ArchiveContent,
  type ArchiveReadOptions,
} from './github/pull-archive'
import {
  readPulledMetadata,
  repoInfoPullFailure,
  resolvePullBase,
  type PullErrorCodes,
  type RepoInfoErrorCodes,
} from './github/pull-base'
import { summarizeLeafReadFailures } from './github/leaf-read-failure'
import {
  PUSH_STAGE_REFS,
  PUSH_STAGE_BASE_TREE,
  PUSH_STAGE_UPLOAD,
  PUSH_STAGE_COMMIT,
  PUSH_STAGE_FINALIZE,
  type PushProgressCallback,
} from '../sync/push-stages'

export {
  NOTES_PATH,
  NOTES_METADATA_PATH,
  ARCHIVE_PATH,
  ARCHIVE_METADATA_PATH,
  getBasePath,
  getMetadataPath,
  parseRateLimitResponse,
}
export type { RateLimitInfo }

export interface SaveResult {
  success: boolean
  message: string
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
  /**
   * #387: ref の更新が非 fast-forward（422）で拒否された＝同時 Push で他の端末が先に着地した。
   * 競合として扱い、呼び出し側が取得し直して再マージする（失敗扱いで止めない）
   */
  raced?: boolean
}

export interface TestResult {
  success: boolean
  message: string
  rateLimitInfo?: RateLimitInfo
  /** エラー発生箇所を特定するための一意コード（例: E-3001） */
  errorCode?: string
  /** HTTPレスポンスのステータスコード（レスポンスが取得できた場合のみ） */
  httpStatus?: number
  /** トークンの有効期限（`YYYY-MM-DD`。GitLab の接続テストが成功し、読めたときだけ。#384 PR 12b） */
  tokenExpiresAt?: string
}

export interface PullResult {
  success: boolean
  message: string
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
  /** PullOptions.archive を渡したときだけ。Home と同じコミットから読んだアーカイブ（#332 D） */
  archive?: ArchiveContent
  /**
   * リモートの metadata.json（Home またはアーカイブ）が壊れていたので、手元の構造
   * （ID・order・バッジ）を引き継いだ（#394）。正常な Pull では付かない。警告トーストを出す
   */
  metadataRepaired?: true
}

/**
 * Pull時の優先情報
 */
export interface PullPriority {
  /** 第1優先: URLで指定されたリーフのパス（notes/を除いた相対パス） */
  leafPaths: string[]
  /** 第2優先: URLで指定されたリーフと同じノートID */
  noteIds: string[]
}

/**
 * リーフのメタ情報（コンテンツ取得前に分かる情報）
 */
export interface LeafSkeleton {
  id: string
  title: string
  noteId: string
  order: number
  badgeIcon?: string
  badgeColor?: string
}

/**
 * Pull時のオプション
 */
export interface PullOptions {
  /** ノート構造確定時のコールバック（リーフ取得前に呼ばれる）。優先情報を返す */
  onStructure?: (
    notes: Note[],
    metadata: Metadata,
    leafSkeletons: LeafSkeleton[]
  ) => PullPriority | void
  /** 各リーフ取得完了時のコールバック */
  onLeaf?: (leaf: Leaf) => void
  /** 第1優先リーフ全取得完了時のコールバック */
  onPriorityComplete?: () => void
  /** blob SHAキャッシュ: SHAをキーにしたLeafのMap（一致すればfetchスキップ） */
  cachedLeaves?: Map<string, Leaf>
  /**
   * アーカイブも同じコミット（Home を読んだ tree）から読み直す（#332 D）。アーカイブを使っている
   * 端末（ロード済み、またはキャッシュが空でない）だけが渡す。使っていない端末は渡さず、
   * 取得量は従来と同じ。アーカイブ部分の失敗は Pull の失敗
   */
  archive?: ArchiveReadOptions
  /**
   * 手元の Home のノート・リーフ（と metadata）。リモートの metadata.json が壊れているときだけ使い、
   * ID・order・バッジを引き継ぐ（#394）。省略時は初期値
   */
  local?: LocalStructure
}

// Pull のエラーコード（pull-base.ts の共通処理に渡す）
/** Pull（Home）のリポジトリ情報の読み取りの失敗 */
const HOME_REPO_INFO_CODES: RepoInfoErrorCodes = {
  notFound: 'E-2001',
  rateLimited: 'E-2002',
  noPermission: 'E-2003',
  failed: 'E-2004',
}

/** アーカイブのリポジトリ情報の読み取りの失敗（401 も E-4004） */
const ARCHIVE_REPO_INFO_CODES: RepoInfoErrorCodes = {
  notFound: 'E-4002',
  rateLimited: 'E-4003',
  failed: 'E-4004',
}

const HOME_PULL_CODES: PullErrorCodes = {
  refRateLimited: 'E-2012',
  refFailed: 'E-2011',
  treeRateLimited: 'E-2005',
  treeFailed: 'E-2006',
  treeTruncated: 'E-2007',
  commitFailed: 'E-2013',
  commitRateLimited: 'E-2017',
  treeMissing: 'E-2014',
  metadataFetchFailed: 'E-2015',
  metadataUnreadable: 'E-2016',
}
const ARCHIVE_PULL_CODES: PullErrorCodes = {
  refRateLimited: 'E-4011',
  refFailed: 'E-4010',
  treeRateLimited: 'E-4005',
  treeFailed: 'E-4006',
  treeTruncated: 'E-4007',
  commitFailed: 'E-4012',
  commitRateLimited: 'E-4016',
  treeMissing: 'E-4013',
  metadataFetchFailed: 'E-4014',
  metadataUnreadable: 'E-4015',
}

// コンテンツ取得を並列化する際の上限（HTTP/2では同時接続数制限が緩和されている）
const CONTENT_FETCH_CONCURRENCY = 10

/**
 * 既存ファイルのSHAを取得
 * ファイルが存在しない場合はnullを返す
 */
export async function fetchCurrentSha(path: string, settings: Settings): Promise<string | null> {
  return new GithubRemote(settings).getFileSha(path)
}

/**
 * GitHubにノートを保存（旧実装、後方互換性のため残す）
 */
export async function saveToGitHub(
  leaf: Leaf,
  notes: Note[],
  settings: Settings
): Promise<SaveResult> {
  // 設定の検証
  const validation = validateGitHubSettings(settings)
  if (!validation.valid) {
    return {
      success: false,
      message: validation.errorKey || 'github.networkError',
    }
  }

  const path = buildPath(leaf, notes)
  const encodedContent = encodeContent(leaf.content)
  const sha = await fetchCurrentSha(path, settings)

  const body: any = {
    message: 'Agasteer push',
    content: encodedContent,
    committer: {
      name: 'agasteer',
      email: 'agasteer@users.noreply.github.com',
    },
  }

  // 既存ファイルの場合はSHAを含める
  if (sha) {
    body.sha = sha
  }

  // 成功か失敗か（例外も失敗）だけを見る。旧実装なので GitHub 専用の操作を直接使う
  const ok = await new GithubRemote(settings).putFile(path, JSON.stringify(body))
  return ok
    ? { success: true, message: 'github.pushOk' }
    : { success: false, message: 'github.networkError' }
}

/**
 * Push用のオプション
 */
export interface PushOptions {
  /** Homeのリーフ */
  leaves: Leaf[]
  /** Homeのノート */
  notes: Note[]
  /** 設定 */
  settings: Settings
  /** Homeのローカルメタデータ */
  localMetadata?: Metadata
  /** アーカイブのリーフ（ロード済みの場合のみ指定） */
  archiveLeaves?: Leaf[]
  /** アーカイブのノート（ロード済みの場合のみ指定） */
  archiveNotes?: Note[]
  /** アーカイブのローカルメタデータ（ロード済みの場合のみ指定） */
  archiveMetadata?: Metadata
  /** アーカイブがロード済みかどうか */
  isArchiveLoaded?: boolean
  /**
   * Push 進捗通知（#238）。残りステージ数（5→1）を各ステージ開始時に通知する。
   * ステージ対応は src/lib/sync/push-stages.ts を参照。
   */
  onProgress?: PushProgressCallback
  /**
   * 打ち切り（#433）。着地の手順（`commitTree`）に入る前の読み取り（段階 5・4）にだけ付ける。
   * 打ち切られたら、着地の手順には入らず失敗で終わる（リモートは何も変わらない）。
   * 着地の手順（GitHub の tree・コミット・ref 更新、GitLab の Commits API）には付けない
   * （送ったかもしれない書き込みを途中で捨てると、着地したかどうかが分からなくなる）
   */
  signal?: AbortSignal
  /**
   * 着地の手順（`commitTree`）に入る直前に 1 回だけ呼ぶ（#433）。呼ばれる前に打ち切った Push は
   * リモートを変えていないことが保証される（呼び出し側が、打ち切ってよいか・飛行中フラグが要るかを決める）
   */
  onLandingStart?: () => void
}

/**
 * HTTP の失敗（`remote` が正規化したもの）を、Push の失敗結果にする。
 * レート制限なら rateLimited、そうでなければ message・errorCode。HTTP 以外の失敗
 * （応答の本文が壊れていて値を取り出せない）は、従来どおり例外として扱う（呼び出し側の catch が networkError にする）。
 *
 * GitLab だけの印（#384。GitHub の失敗には付かないので、GitHub の結果は変わらない）:
 * - 保護ブランチでの拒否（`protectedBranch`。`commitTree` の段階 `ref` だけ）は、その段階の E コード（E-1016）のまま
 *   文言だけ `github.protectedBranch`
 * - 権限不足の 403（`insufficientScope`）は、その段階の E コードのまま文言だけ `settings.gitlab.scopeMissing`
 * - 送る前の検査で止めたパスの重なり（`duplicatePath`）は、例外の経路と同じ E-1017 で文言だけ `github.duplicatePath`
 */
function pushFailure(
  failure: RemoteFailure,
  message: string,
  errorCode: string,
  rateLimitedCode: string
): SaveResult {
  if (failure.kind === 'malformed' && failure.duplicatePath) {
    return { success: false, message: 'github.duplicatePath', errorCode: 'E-1017' }
  }
  if (failure.kind !== 'http') throw new Error(`Unexpected remote failure: ${failure.kind}`)
  if (failure.protectedBranch) {
    return {
      success: false,
      message: 'github.protectedBranch',
      errorCode,
      httpStatus: failure.httpStatus,
    }
  }
  if (failure.insufficientScope) {
    return {
      success: false,
      message: 'settings.gitlab.scopeMissing',
      errorCode,
      httpStatus: failure.httpStatus,
    }
  }
  if (isRateLimitedFailure(failure)) {
    return {
      success: false,
      message: 'github.rateLimited',
      rateLimitInfo: failure.rateLimitInfo,
      errorCode: rateLimitedCode,
      httpStatus: failure.httpStatus,
    }
  }
  return { success: false, message, errorCode, httpStatus: failure.httpStatus }
}

/**
 * GitLab の Push の最初のプロジェクトの読み取りの失敗の文言（§3.4。§4.14 の直し 1）。E コードはその段階の E-1002 のまま。
 * - 401: トークンが無効か期限切れ（GitLab の 401 は認証の失敗だけ。トークンには最長 1 年の期限がある）
 * - 404: プロジェクトが無いか、アクセス権が無い（GitLab は見えないプロジェクトにも 404 を返す）
 * それ以外（権限不足の 403・429 など）は null で、`pushFailure` に任せる。GitHub では呼ばない
 */
function gitlabRepoInfoWording(failure: RemoteFailure & { kind: 'http' }): string | null {
  if (failure.insufficientScope) return null
  if (failure.httpStatus === 401) return 'settings.gitlab.invalidToken'
  if (failure.httpStatus === 404) return 'github.repoNotFoundOrNoAccess'
  return null
}

/**
 * Push の最初の metadata.json の読み取りの HTTP の失敗（E-1009）。
 * レート制限も E-1009 の `github.metadataFetchFailed` のまま（pushFailure の rateLimited には通さない）。
 * 権限不足の 403（GitLab だけ）は E-1009 のまま文言だけ `settings.gitlab.scopeMissing`（#384）
 */
function metadataFetchFailure(failure: RemoteFailure & { kind: 'http' }): SaveResult {
  return {
    success: false,
    message: failure.insufficientScope
      ? 'settings.gitlab.scopeMissing'
      : 'github.metadataFetchFailed',
    errorCode: 'E-1009',
    httpStatus: failure.httpStatus,
  }
}

const COMMIT_STAGE_TO_PUSH_STAGE: Record<CommitStage, number> = {
  upload: PUSH_STAGE_UPLOAD,
  commit: PUSH_STAGE_COMMIT,
  finalize: PUSH_STAGE_FINALIZE,
}

/**
 * Git Tree APIを使って全リーフを1コミットでPush
 *
 * .agasteer/notes/と.agasteer/archive/を完全に再構築することで削除・リネームを確実に処理
 * （ここで組み立てるのはできあがる tree の全エントリ。GitHub への送信は base_tree ＋差分。#426・tree-diff.ts）
 * .agasteer/以外のファイル（README等）は保持される
 * 旧形式(notes/)からの移行: 旧notes/ディレクトリは削除される
 */
export async function pushAllWithTreeAPI(
  leaves: Leaf[],
  notes: Note[],
  settings: Settings,
  localMetadata?: Metadata
): Promise<SaveResult>
export async function pushAllWithTreeAPI(options: PushOptions): Promise<SaveResult>
export async function pushAllWithTreeAPI(
  leavesOrOptions: Leaf[] | PushOptions,
  notesArg?: Note[],
  settingsArg?: Settings,
  localMetadataArg?: Metadata
): Promise<SaveResult> {
  // オーバーロードの解決
  const isOptionsArg = !Array.isArray(leavesOrOptions)
  const leaves = isOptionsArg ? leavesOrOptions.leaves : leavesOrOptions
  const notes = isOptionsArg ? leavesOrOptions.notes : notesArg!
  const settings = isOptionsArg ? leavesOrOptions.settings : settingsArg!
  const localMetadata = isOptionsArg ? leavesOrOptions.localMetadata : localMetadataArg
  const archiveLeaves = isOptionsArg ? leavesOrOptions.archiveLeaves : undefined
  const archiveNotes = isOptionsArg ? leavesOrOptions.archiveNotes : undefined
  const archiveMetadata = isOptionsArg ? leavesOrOptions.archiveMetadata : undefined
  const isArchiveLoaded = isOptionsArg ? leavesOrOptions.isArchiveLoaded : false
  const onProgress = isOptionsArg ? leavesOrOptions.onProgress : undefined
  const signal = isOptionsArg ? leavesOrOptions.signal : undefined
  const onLandingStart = isOptionsArg ? leavesOrOptions.onLandingStart : undefined
  // 進捗通知はベストエフォート。コールバック内の例外で Push 本体を
  // 巻き込まない（catch 節が networkError と誤判定するのを防ぐ）
  const notifyStage = (remainingStages: number) => {
    try {
      onProgress?.(remainingStages)
    } catch (e) {
      console.warn('Push progress callback threw:', e)
    }
  }

  // 設定の検証
  const validation = validateGitHubSettings(settings)
  if (!validation.valid) {
    return {
      success: false,
      message: validation.errorKey || 'github.networkError',
      errorCode: 'E-1018',
    }
  }

  const remote = createSyncRemote(settings)
  // Push の手順の中の読み取り（従来の共有ヘッダで送る。形は同期先の実装が決める）。
  // 打ち切り（#433）があれば読み取りに付ける（無いときのリクエストは従来と同じ）
  const pushExtras = signal ? { duringPush: true, signal } : { duringPush: true }

  // POST /git/trees を再試行してよいかの判定に使う（#326）
  const pushStartedAt = Date.now()

  try {
    // ステージ5: repo / ref 取得（空リポジトリ初期化経路もここに含む）
    notifyStage(PUSH_STAGE_REFS)

    // 1. デフォルトブランチを取得
    const repoInfo = await remote.getRepoInfo({ ...pushExtras, cache: 'no-store' })
    if (repoInfo.kind === 'failed') {
      const f = repoInfo.failure
      const wording = remote.id === 'gitlab' && f.kind === 'http' ? gitlabRepoInfoWording(f) : null
      if (wording && f.kind === 'http') {
        return { success: false, message: wording, errorCode: 'E-1002', httpStatus: f.httpStatus }
      }
      return pushFailure(repoInfo.failure, 'github.repoFetchFailed', 'E-1002', 'E-1001')
    }
    const branch = repoInfo.branch

    // 2. 現在のブランチのHEADを取得
    // cache: 'no-store' は必須。キャッシュされたref値で push すると stale な parent の上に
    // 新 commit を作り、ref 更新が 422（非 fast-forward）で失敗し続ける（兄弟コミット量産）。
    const head = await remote.getHead(branch, { ...pushExtras, cache: 'no-store' })
    if (head.kind === 'failed') {
      return pushFailure(head.failure, 'github.branchFetchFailed', 'E-1005', 'E-1003')
    }

    let currentCommitSha: string | null = null
    // 3〜4 で保持するファイル（.agasteer/ 以外）
    const preserveItems: Array<{ path: string; mode: string; type: string; sha: string }> = []
    // 空のリポジトリ（ブランチがまだない場合）は、最初のファイルを作って Git オブジェクトの API が使える状態にする
    if (head.kind === 'empty') {
      const init = await remote.initEmptyRepo()
      if (init.kind === 'failed') {
        if (init.failure.kind !== 'http') throw new Error(`Unexpected remote failure`)
        return {
          success: false,
          message: 'github.treeCreateFailed',
          errorCode: 'E-1004',
          httpStatus: init.failure.httpStatus,
        }
      }
      if (init.kind === 'deferred') {
        // 初期コミットを作らない同期先（GitLab）: 基準コミットは無く、読む tree も無い。
        // GitHub の初期化がルートに置く空の .gitkeep を目標に足して、できあがるファイルの集合を揃える（#381）。
        // GitHub は deferred を返さないので、GitHub の手順は変わらない
        preserveItems.push({
          path: '.gitkeep',
          mode: '100644',
          type: 'blob',
          sha: await calculateGitBlobSha(''),
        })
      } else {
        currentCommitSha = init.commitSha
      }
    } else {
      currentCommitSha = head.commitSha
      // ステージ4: base commit / 現行 tree 取得
      // （空リポジトリ経路は初期化込みで「5」に含めるため、ここでのみ通知）
      notifyStage(PUSH_STAGE_BASE_TREE)
    }

    // 3〜4. 現在のコミットの tree を全件読む（空リポジトリの初期化直後は、初期コミットの tree）
    const existingNotesFiles = new Map<string, string>() // path -> sha (for .agasteer/notes/)
    const existingArchiveFiles = new Map<string, string>() // path -> sha (for .agasteer/archive/)
    // H0 の tree の全件（差分の actions を出す同期先＝GitLab が使う。GitHub は readTree で読んだ一覧を自分で持つ。#426）
    let baseEntries: RemoteTreeEntry[] = []

    // 空 tree の取得は 404 になり得る。保持するファイルは無いので、取得せず続行する（#326）。
    // 初期コミットを作らない同期先の空リポジトリ（基準コミットが無い）は読まない
    const baseTree: ReadTreeResult =
      currentCommitSha === null
        ? { kind: 'empty' }
        : await remote.readTree(currentCommitSha, {
            ...pushExtras,
            purpose: 'push',
          })
    if (baseTree.kind === 'failed') {
      if (baseTree.stage === 'commit') {
        return pushFailure(baseTree.failure, 'github.commitFetchFailed', 'E-1007', 'E-1006')
      }
      // #326: 既存ツリーが読めないまま続行すると、保持対象が空の tree になり
      // .agasteer/ 以外のファイルや未ロードのアーカイブが消えるので、ここで中止する
      if (baseTree.failure.kind === 'truncated') {
        throw new Error(
          'Repository tree is too large (truncated). Push aborted to prevent data loss.'
        )
      }
      return pushFailure(baseTree.failure, 'github.treeFetchFailed', 'E-1019', 'E-1008')
    }
    if (baseTree.kind === 'ready') {
      if (!baseTree.entries) {
        return {
          success: false,
          message: 'github.treeFetchFailed',
          errorCode: 'E-1019',
          httpStatus: baseTree.httpStatus,
        }
      }
      baseEntries = baseTree.entries
      for (const entry of baseTree.entries) {
        if (entry.type === 'blob') {
          if (entry.path.startsWith(`${NOTES_PATH}/`)) {
            // .agasteer/notes/以下のファイルのSHAを記録
            existingNotesFiles.set(entry.path, entry.sha)
          } else if (entry.path.startsWith(`${ARCHIVE_PATH}/`)) {
            // .agasteer/archive/以下のファイルのSHAを記録
            existingArchiveFiles.set(entry.path, entry.sha)
          } else {
            // .agasteer/以外のファイルを全て保持
            preserveItems.push({
              path: entry.path,
              mode: entry.mode,
              type: entry.type,
              sha: entry.sha,
            })
          }
        }
      }
    }

    // .gitkeep用の空コンテンツのSHA（常に同じ）
    const emptyGitkeepSha = await calculateGitBlobSha('')

    // 既存のmetadata.jsonからpushCountを取得（同一commitのtreeからBlob APIで読み取り）
    let currentPushCount = 0
    let existingMetadata: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 0 }
    let existingArchiveMetadata: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 0 }
    const metadataJsonSha = existingNotesFiles.get(NOTES_METADATA_PATH)
    // アーカイブの metadata.json は、ロード済みのときだけ読む（#426）。
    // 結果は buildPushMetadata と detectChanges が「ロード済み」のときにしか使わないので、
    // 未ロードのときは読んでも捨てるだけ（通信が 1 件増える）。
    // 2 つの blob は互いの結果を使わないので並列に要求する（home → archive の順に呼び出す）。
    // どちらも同じ tree 由来の SHA 指定の読みで、不変。
    const archiveMetadataJsonSha = isArchiveLoaded
      ? existingArchiveFiles.get(ARCHIVE_METADATA_PATH)
      : undefined
    const homeBlobPromise = metadataJsonSha
      ? remote.readBlob(metadataJsonSha, pushExtras)
      : undefined
    // home の失敗で先に return しても、archive 側の reject が unhandled rejection にならないよう、
    // 失敗は握りつぶした Promise にする（現行も archive の読み失敗は無視していた）
    const archiveBlobPromise = archiveMetadataJsonSha
      ? remote.readBlob(archiveMetadataJsonSha, pushExtras).catch(() => undefined)
      : undefined
    if (homeBlobPromise) {
      // home 側の reject は、現行どおり await で呼び出し元へ伝わる。
      // archive の読みが先に終わっても home の判定が先（エラーの優先順位は変えない）
      // metadata.jsonが既存treeに存在する → Blob APIで取得（同一commitから読み取り）
      const metadataBlob = await homeBlobPromise
      if (metadataBlob.kind === 'failed' && metadataBlob.failure.kind === 'http') {
        return metadataFetchFailure(metadataBlob.failure)
      }
      // 応答の本文が読めない（元のバイト列が無い）場合は、下の catch で中止になる
      let metadataBytes: Uint8Array | undefined
      try {
        if (metadataBlob.kind === 'failed') throw new Error('metadata.json blob is unreadable')
        metadataBytes = metadataBlob.bytes
        existingMetadata = JSON.parse(new TextDecoder().decode(metadataBytes))
        currentPushCount = existingMetadata.pushCount || 0
      } catch (e) {
        // #394: 受け取った内容が tree の指す blob と同一なら、リモートのファイル自体が壊れている。
        // Pull は手元の構造を引き継いで成功にするので、ここで止めると、壊れたまま直せなくなる。
        // 既定値（pushCount 0）で続行し、このあとの Push が metadata.json を正しい内容に書き直す。
        // 同一でない（転送の破損かもしれない・応答が読めない）ときは従来どおり中止する
        if (
          metadataBytes &&
          (await calculateGitBlobShaFromBytes(metadataBytes)) === metadataJsonSha
        ) {
          console.warn('metadata.json is invalid in the repository, rewriting it on this push')
          existingMetadata = { version: 1, notes: {}, leaves: {}, pushCount: 0 }
          currentPushCount = 0
        } else {
          return { success: false, message: 'github.metadataFetchFailed', errorCode: 'E-1010' }
        }
      }
    }
    // metadata.jsonがtreeにない場合 = 初回Push → currentPushCount=0のまま（正常）

    // アーカイブのmetadata.jsonを取得（同一commitのtreeからBlob APIで読み取り）
    if (archiveBlobPromise) {
      try {
        const archiveBlob = await archiveBlobPromise
        if (archiveBlob && archiveBlob.kind === 'ok') {
          const decoded = new TextDecoder().decode(archiveBlob.bytes)
          existingArchiveMetadata = JSON.parse(decoded)
        }
      } catch (e) {
        // アーカイブmetadataの読み取り失敗はデフォルト値で続行（差分比較にのみ使用）
      }
    }

    // metadata.jsonを生成（pushCountはまだインクリメントしない）
    // notes/leaves → Metadata 構築・__priority__ 復元は push-tree.ts の純粋関数へ委譲
    const metadata = buildPushMetadata({
      notes,
      leaves,
      localMetadata,
      existingMetadata,
      pushCount: currentPushCount,
      world: 'home',
    })

    // アーカイブがロード済みなら archive 用 Metadata も構築（pushCount は常に 0・priority なし）
    // hasAnyChanges 判定（detectChanges）で archiveMeta の有無を見るため、
    // ロード条件が満たされない場合は undefined のままにする（元挙動を保存）。
    let archiveMeta: Metadata | undefined
    if (isArchiveLoaded && archiveNotes && archiveLeaves) {
      archiveMeta = buildPushMetadata({
        notes: archiveNotes,
        leaves: archiveLeaves,
        existingMetadata: existingArchiveMetadata,
        pushCount: 0,
        world: 'archive',
      })
    }

    // tree エントリ配列（preserve/gitkeep/leaf blob/archive）を純粋関数で構築
    const { treeItems, changedHomeLeafPaths, changedArchiveLeafPaths } = await buildTreeItems({
      notes,
      leaves,
      archiveNotes,
      archiveLeaves,
      isArchiveLoaded,
      existingNotesFiles,
      existingArchiveFiles,
      preserveItems,
      emptyGitkeepSha,
      archiveMetadata: archiveMeta,
    })

    // metadata差分を含めて変更チェック（pushCountのインクリメントは除外）
    const { metadataChanged, archiveMetadataChanged, leafChanged, hasAnyChanges } = detectChanges({
      existingMetadata,
      metadata,
      currentPushCount,
      changedHomeLeafPaths,
      changedArchiveLeafPaths,
      isArchiveLoaded,
      archiveNotes,
      archiveLeaves,
      archiveMeta,
      existingArchiveMetadata,
    })
    if (!hasAnyChanges) {
      // 変更がない場合は何もせずに成功を返す
      return {
        success: true,
        message: 'github.noChanges',
        commitSha: currentCommitSha ?? undefined,
        parentSha: currentCommitSha ?? undefined,
      }
    }

    // アーカイブがロードされていない場合は、既存のアーカイブファイルを保持
    if (!isArchiveLoaded || !archiveNotes || !archiveLeaves) {
      for (const [path, sha] of existingArchiveFiles) {
        treeItems.push({
          path,
          mode: '100644',
          type: 'blob',
          sha,
        })
      }
    }

    // 変更がある場合のみpushCountをインクリメントし、metadata.jsonを追加
    const metadataToWrite = normalizeMetadata(metadata, currentPushCount + 1)
    const metadataContent = JSON.stringify(metadataToWrite, null, 2)

    treeItems.push({
      path: NOTES_METADATA_PATH,
      mode: '100644',
      type: 'blob',
      content: metadataContent,
    })

    // #433: ここから先は着地の手順（書き込み）。打ち切られていたら入らない。
    // 読み取りが返ったあとの手元の計算（ハッシュ・差分の組み立て）の間に打ち切られた場合も、ここで止まる。
    // 打ち切りの判定とこの確認は同じ同期区間で行われるので、「打ち切ったのに書き込みが始まる」窓は無い
    if (signal?.aborted) {
      throw new DOMException('Push aborted before landing', 'AbortError')
    }
    onLandingStart?.()

    // 新 tree 作成（= 本文アップロード、支配的に重い）→ commit 作成 → ref 更新（着地）。
    // 各段階の開始時に進捗を通知する（ステージ3→2→1）
    const committed = await remote.commitTree({
      branch,
      baseCommitSha: currentCommitSha,
      baseEntries,
      entries: treeItems,
      startedAt: pushStartedAt,
      onStage: (stage) => notifyStage(COMMIT_STAGE_TO_PUSH_STAGE[stage]),
    })
    if (committed.kind === 'failed') {
      // 「同時 Push で負けた」競合（#387）。GitHub は非 fast-forward の 422（段階は ref）だけ。
      // GitLab は送る直前の読み直しで先端が動いていた（応答なし）か、送ったコミットの 400（段階は commit）。
      // どの段階でも、取得し直して比較の流れに乗せる（GitHub は段階が ref だけなので、先に判定しても同じ結果）
      if (committed.raced) {
        return {
          success: false,
          message: 'github.pushRaced',
          errorCode: 'E-1016',
          ...(committed.failure.kind === 'http'
            ? { httpStatus: committed.failure.httpStatus }
            : {}),
          raced: true,
          parentSha: currentCommitSha ?? undefined,
        }
      }
      if (committed.stage === 'tree') {
        return pushFailure(committed.failure, 'github.treeCreateFailed', 'E-1012', 'E-1011')
      }
      if (committed.stage === 'commit') {
        return pushFailure(committed.failure, 'github.commitCreateFailed', 'E-1014', 'E-1013')
      }
      // 送る直前の先端の読み直しの失敗（GitLab だけ）。先端の読み取りなので、上の HEAD の取得と同じ写像（§1.3）。
      // GitHub は `head` を返さない
      if (committed.stage === 'head') {
        return pushFailure(committed.failure, 'github.branchFetchFailed', 'E-1005', 'E-1003')
      }
      // 保護ブランチでの拒否（GitLab だけ）も、ここで pushFailure が E-1016 のまま専用の文言にする（#384）
      return pushFailure(committed.failure, 'github.branchUpdateFailed', 'E-1016', 'E-1015')
    }
    // できたコミットの親が Push の開始時の先端（H0）でなければ、成功扱いにしない（設計書 §1.2）。
    // 読み直しから送信までの間に他端末が進めた（GitLab）。lastKnownCommitSha を H0 のまま据え置くため、
    // 同時 Push で負けたときと同じ結果にする（取得し直し、次の stale 判定が先端を検出して比較・マージに回す）。
    // GitHub は fast-forward のみで、親は常に H0 なので、ここには来ない
    if (committed.parentSha !== currentCommitSha) {
      return {
        success: false,
        message: 'github.pushRaced',
        errorCode: 'E-1016',
        raced: true,
        parentSha: currentCommitSha ?? undefined,
      }
    }
    const newCommitSha = committed.commitSha

    // #317: 診断ログ用に ref を読み直して PATCH した SHA と照合（記録専用・await しない）
    void recordRefVerification(settings, branch, newCommitSha)

    return {
      success: true,
      message: 'github.pushOk',
      changedLeafCount: changedHomeLeafPaths.length,
      changedArchiveLeafCount: changedArchiveLeafPaths.length,
      metadataOnlyChanged: !leafChanged && (metadataChanged || archiveMetadataChanged),
      commitSha: newCommitSha,
      parentSha: currentCommitSha ?? undefined,
    }
  } catch (error) {
    if (signal?.aborted) {
      // #433: 呼び出し側がタイムアウトで打ち切った（着地の手順の前）。リモートは何も変わっていない
      console.warn('Push aborted before landing:', error)
    } else {
      console.error('Push error:', error)
    }
    return {
      success: false,
      message: 'github.networkError',
      errorCode: 'E-1017',
    }
  }
}

/**
 * GitHubからPull
 *
 * 段階ロード対応:
 * 1. ノート構造とmetadataを取得 → onStructureコールバック
 * 2. 優先度でソートしてリーフを並列取得 → 各リーフ取得時にonLeafコールバック
 * 3. 第1優先リーフ取得完了 → onPriorityCompleteコールバック
 */
export async function pullFromGitHub(
  settings: Settings,
  options?: PullOptions
): Promise<PullResult> {
  const defaultMetadata: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 0 }

  const validation = validateGitHubSettings(settings)
  if (!validation.valid) {
    return {
      success: false,
      message: validation.errorKey || 'github.networkError',
      errorCode: 'E-2010',
      notes: [],
      leaves: [],
      metadata: defaultMetadata,
    }
  }

  const remote = createSyncRemote(settings)

  try {
    const repoInfo = await remote.getRepoInfo({ cache: 'no-store' })
    if (repoInfo.kind === 'failed') {
      const f = repoInfo.failure
      if (f.kind !== 'http') throw new Error(`Unexpected remote failure: ${f.kind}`)
      const failure = repoInfoPullFailure(f, HOME_REPO_INFO_CODES, remote.id)
      return { ...failure, notes: [], leaves: [], metadata: defaultMetadata }
    }
    const defaultBranch = repoInfo.branch

    // ref → コミット → tree を読み、Pull の基準コミットを確定する（#332 A: 1 つのコミットに固定）
    const base = await resolvePullBase(remote, defaultBranch, HOME_PULL_CODES)
    if (base.kind === 'failed') {
      return { ...base.failure, notes: [], leaves: [], metadata: defaultMetadata }
    }
    if (base.kind === 'empty') {
      // 空リポジトリ・全ファイルを削除したコミット: コールバックを呼んでUIを正常状態に遷移させる
      // 1. onStructure: ノート構造を設定（空）
      options?.onStructure?.([], defaultMetadata, [])
      // 2. onPriorityComplete: isFirstPriorityFetched=true, isLoadingUI=false を設定
      options?.onPriorityComplete?.()
      return {
        success: true,
        message: 'github.pullOk',
        notes: [],
        leaves: [],
        metadata: defaultMetadata,
        commitSha: base.commitSha,
        archive: options?.archive ? emptyArchiveContent() : undefined,
      }
    }
    const pullCommitSha = base.commitSha
    const entries = base.entries

    // metadata.jsonをtreeから取得してBlob APIでパース（同一commitから読み取り）。
    // 取得できなければ Pull 全体を失敗にする（既定値の成功にしない）
    let metadata: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 0 }
    let metadataRepaired = false
    const metadataEntry = entries.find((e) => e.type === 'blob' && e.path === NOTES_METADATA_PATH)
    if (metadataEntry) {
      const read = await readPulledMetadata(remote, metadataEntry, HOME_PULL_CODES)
      if ('failure' in read)
        return { ...read.failure, notes: [], leaves: [], metadata: defaultMetadata }
      // 壊れているときは、本文だけリモートから取り込み、構造は手元を引き継ぐ（#394）
      metadata = read.repaired ? carryOverLocalMetadata(options?.local, 'home') : read.metadata
      metadataRepaired = read.repaired === true
    }

    // アーカイブも同じ tree から読み直す場合は、構造（metadata.json）をここで読む。
    // 失敗するなら、Home の onStructure（ストアへの反映）より前に Pull を失敗にできる
    let archivePlan: Awaited<ReturnType<typeof prepareArchiveRead>> | undefined
    if (options?.archive) {
      archivePlan = await prepareArchiveRead({
        remote,
        entries,
        commitSha: pullCommitSha,
        codes: ARCHIVE_PULL_CODES,
        options: options.archive,
      })
      if ('failure' in archivePlan) {
        return { ...archivePlan.failure, notes: [], leaves: [], metadata: defaultMetadata }
      }
    }

    // .gitkeep から空ノート、.md からリーフのターゲットを組み立てる（pull-map.ts の共通関数）。
    // コンテンツ取得用のターゲットを事前に作成（メタデータ取得はここで済ませる）
    // ノート構造確定 → onStructureコールバック（優先情報を返してもらう）
    const { notes: sortedNotes, leafTargets } = buildWorldStructure({
      entries,
      basePath: NOTES_PATH,
      metadata,
    })

    // リーフのスケルトン情報を作成（コンテンツ取得前に分かる情報）
    const leafSkeletons: LeafSkeleton[] = leafTargets.map((target) => ({
      id: target.leafMeta.id,
      title: target.title,
      noteId: target.noteId,
      order: target.leafMeta.order,
      badgeIcon: target.leafMeta.badgeIcon,
      badgeColor: target.leafMeta.badgeColor,
    }))

    const priority = options?.onStructure?.(sortedNotes, metadata, leafSkeletons)

    // 優先度でソート（priorityがvoidの場合は空セット）
    const priorityLeafPaths = new Set(priority && 'leafPaths' in priority ? priority.leafPaths : [])
    const priorityNoteIds = new Set(priority && 'noteIds' in priority ? priority.noteIds : [])
    const prioritySets = { leafPaths: priorityLeafPaths, noteIds: priorityNoteIds }

    const getPriority = (target: (typeof leafTargets)[0]): number =>
      getLeafPriority(target, prioritySets)

    const sortedTargets = [...leafTargets].sort((a, b) => {
      const priorityDiff = getPriority(a) - getPriority(b)
      if (priorityDiff !== 0) return priorityDiff
      return a.leafMeta.order - b.leafMeta.order
    })

    // 第1優先リーフの数をカウント
    const priority1Count = sortedTargets.filter((t) => getPriority(t) === 0).length
    let priority1Completed = 0
    let priority1CallbackFired = false

    // 第1優先リーフが0件なら、リーフ取得開始前にUIロック解除
    if (priority1Count === 0) {
      priority1CallbackFired = true
      options?.onPriorityComplete?.()
    }

    // 本文を読む窓口（#382）。GitHub は通信せず、今の 1 件ずつの取得をそのまま呼ぶ。GitLab は取る本文が
    // 多ければまとめ取り（アーカイブ）を 1 回読み、429 は 1 回だけ待つ。キャッシュで省くものは数えない
    const batch = await remote.openBlobBatch({
      commitSha: pullCommitSha,
      scope: 'notes',
      files: sortedTargets
        .filter((t) => !options?.cachedLeaves?.get(t.entry.sha)?.content)
        .map((t) => ({ path: t.entry.path, sha: t.entry.sha })),
    })

    // リーフを並列取得（コールバック付き）
    // 失敗したリーフのパスと失敗を追跡（失敗はまとめた文言を決める。#384）
    const failedLeafPaths: string[] = []
    const leafFailures: RemoteFailure[] = []

    const leaves = await runWithConcurrency(
      sortedTargets,
      CONTENT_FETCH_CONCURRENCY,
      async (target) => {
        // blob SHAキャッシュ: IndexedDBのSHAと一致すればfetchスキップ
        const cached = options?.cachedLeaves?.get(target.entry.sha)
        if (cached?.content) {
          const leaf = buildLeafFromTarget(target, cached.content, target.entry.sha)
          options?.onLeaf?.(leaf)
          if (getPriority(target) === 0) {
            priority1Completed++
            if (priority1Completed >= priority1Count && !priority1CallbackFired) {
              priority1CallbackFired = true
              options?.onPriorityComplete?.()
            }
          }
          return leaf
        }

        const contentRes = await batch.readText({
          path: target.entry.path,
          sha: target.entry.sha,
        })
        if (contentRes.kind === 'failed') {
          // 失敗を記録
          failedLeafPaths.push(target.relativePath)
          leafFailures.push(contentRes.failure)
          console.error(
            `Failed to fetch leaf: ${target.relativePath} (status: ${
              'httpStatus' in contentRes.failure ? contentRes.failure.httpStatus : undefined
            })`
          )
          return null
        }

        const leaf = buildLeafFromTarget(target, contentRes.text, target.entry.sha)

        // 各リーフ取得完了時のコールバック
        options?.onLeaf?.(leaf)

        // 第1優先リーフの完了チェック
        if (getPriority(target) === 0) {
          priority1Completed++
          if (priority1Completed >= priority1Count && !priority1CallbackFired) {
            priority1CallbackFired = true
            options?.onPriorityComplete?.()
          }
        }

        return leaf
      }
    )

    // リーフ取得に失敗したものがあれば、Pull全体を失敗として扱う
    // これにより、不完全な状態でのPushによるデータ消失を防ぐ
    if (failedLeafPaths.length > 0) {
      console.error(
        `Pull incomplete: ${failedLeafPaths.length} leaves failed to fetch:`,
        failedLeafPaths
      )
      return {
        success: false,
        // 権限不足の 403（GitLab だけ）が混ざっていれば、E-2008 のまま文言だけ scopeMissing（#384）
        ...summarizeLeafReadFailures(leafFailures, 'github.pullIncomplete'),
        notes: [],
        leaves: [],
        metadata: defaultMetadata,
        errorCode: 'E-2008',
      }
    }

    // アーカイブの本文を読む（Home が全部そろった後。1 件でも失敗したら Pull 全体の失敗）
    let archive: ArchiveContent | undefined
    if (archivePlan && 'fetchLeaves' in archivePlan) {
      const read = await archivePlan.fetchLeaves()
      if ('failure' in read) {
        return { ...read.failure, notes: [], leaves: [], metadata: defaultMetadata }
      }
      archive = read.content
    }

    // orderでソート
    const sortedLeaves = leaves.sort((a, b) => a.order - b.order)
    if (archivePlan && 'repaired' in archivePlan && archivePlan.repaired) metadataRepaired = true

    return {
      success: true,
      message: 'github.pullOk',
      notes: sortedNotes,
      leaves: sortedLeaves,
      metadata,
      commitSha: pullCommitSha,
      archive,
      ...(metadataRepaired ? { metadataRepaired: true as const } : {}),
    }
  } catch (error) {
    console.error('GitHub pull error:', error)
    return {
      success: false,
      message: 'github.networkError',
      notes: [],
      leaves: [],
      metadata: defaultMetadata,
      errorCode: 'E-2009',
    }
  }
}

/**
 * #360 T37: fetchRemoteHeadSha の失敗結果。HTTP ステータスとレート制限を添える。
 * 401・403 は認証エラー、それ以外は通信エラー。HTTP の失敗でないもの（応答の本文が壊れている）は
 * 従来どおり例外として扱い、通信エラーにする
 */
function headShaFailure(failure: RemoteFailure, stage: HeadShaStage): FetchHeadShaResult {
  if (failure.kind !== 'http') {
    return {
      status: 'network_error',
      error: new Error(`Unexpected remote failure: ${failure.kind}`),
    }
  }
  const extra: { httpStatus: number; stage: HeadShaStage; rateLimitInfo?: RateLimitInfo } = {
    httpStatus: failure.httpStatus,
    stage,
  }
  if (failure.rateLimitInfo) extra.rateLimitInfo = failure.rateLimitInfo
  if (failure.httpStatus === 401 || failure.httpStatus === 403) {
    // 権限不足の 403（GitLab だけ）は印を添える（中止の文言を固定文言にする。#384）
    return failure.insufficientScope
      ? { status: 'auth_error', ...extra, insufficientScope: true }
      : { status: 'auth_error', ...extra }
  }
  return { status: 'network_error', ...extra }
}

/**
 * リモートHEADのcommit SHAを取得（Stale検出用）
 *
 * Refs APIを使用してリモートのHEAD commit SHAを軽量に取得する。
 * pushCountではなくcommit SHAで比較することで、アプリを経由しない
 * 直接git pushも検出可能になる。
 *
 * @returns FetchHeadShaResult - commit SHAまたはエラー状態
 */
export async function fetchRemoteHeadSha(
  settings: Settings,
  // #321: 打ち切り用（競合マージ反映前の HEAD 確認の時間上限）。未指定なら従来どおり
  signal?: AbortSignal
): Promise<FetchHeadShaResult> {
  const validation = validateGitHubSettings(settings)
  if (!validation.valid) return { status: 'settings_invalid' }
  const abort = signal ? { signal } : {}

  try {
    const remote = createSyncRemote(settings)
    const repoInfo = await remote.getRepoInfo({ cache: 'no-store', ...abort })
    // #360 T37: 中止時の文言の出し分け用に、HTTP ステータスとレート制限を添える
    if (repoInfo.kind === 'failed') return headShaFailure(repoInfo.failure, 'repo')

    const head = await remote.getHead(repoInfo.branch, { cache: 'no-store', ...abort })
    if (head.kind === 'empty') return { status: 'empty_repository' }
    if (head.kind === 'failed') return headShaFailure(head.failure, 'ref')
    return { status: 'success', commitSha: head.commitSha }
  } catch (e) {
    return { status: 'network_error', error: e }
  }
}

/**
 * リモートのpushCountを取得（Stale編集検出用）
 *
 * ## Stale（ステイル）とは
 * 「Stale = 古くなった」状態を指す。
 * 例: PCでPull→スマホで編集してPush→PCで編集を続行
 * この時、PCのローカルデータはリモートより古い（Stale）状態。
 * PCからそのままPushすると、スマホでの変更が上書きされてしまう。
 *
 * ## 判定ロジック
 * リモートのpushCount > ローカルのlastPulledPushCount → Stale
 *
 * ## 処理フェーズ
 *   Phase 1: 設定バリデーション
 *   Phase 2: metadata.json取得
 *   Phase 3: レスポンス解析・結果判定
 *
 * @returns FetchPushCountResult - 明確な状態を持つ結果オブジェクト
 */
export async function fetchRemotePushCount(settings: Settings): Promise<FetchPushCountResult> {
  // Phase 1: 設定バリデーション
  const validation = validateGitHubSettings(settings)
  if (!validation.valid) {
    return { status: 'settings_invalid' }
  }

  // Phase 2: metadata.json取得
  try {
    const metadata = await createSyncRemote(settings).readFileAtHead(NOTES_METADATA_PATH)

    // Phase 3: レスポンス解析・結果判定
    if (metadata.kind === 'ok') {
      const parsed = JSON.parse(metadata.text)
      return { status: 'success', pushCount: parsed.pushCount || 0 }
    }

    // 404/409: 空リポジトリ、またはmetadata.jsonがまだない
    const failure = metadata.failure
    if (failure.kind === 'http') {
      if (failure.httpStatus === 404 || failure.httpStatus === 409) {
        return { status: 'empty_repository' }
      }

      // 401/403: 認証エラー
      if (failure.httpStatus === 401 || failure.httpStatus === 403) {
        return { status: 'auth_error' }
      }
    }

    // その他のエラー（500等）はネットワークエラーとして扱う
    return { status: 'network_error' }
  } catch (e) {
    console.warn('Failed to fetch remote pushCount:', e)
    return { status: 'network_error', error: e }
  }
}

/**
 * GitHub接続テスト（認証＋リポジトリ参照）
 */
export async function testGitHubConnection(settings: Settings): Promise<TestResult> {
  const validation = validateGitHubSettings(settings)
  if (!validation.valid) {
    return {
      success: false,
      message: validation.errorKey || 'github.networkError',
      errorCode: 'E-3001',
    }
  }

  try {
    const remote = createSyncRemote(settings)
    const result = await remote.checkConnection({ cache: 'no-store' })
    if (result.kind === 'ok') {
      // GitLab だけ: トークンの有効期限を読めたら添える（読めなければ出さない。§1.9・§3.3）
      const tokenExpiresAt = await remote.readTokenExpiry?.({ cache: 'no-store' })
      return {
        success: true,
        message: 'github.connectionOk',
        ...(tokenExpiresAt ? { tokenExpiresAt } : {}),
      }
    }
    const gitlab = remote.id === 'gitlab'

    const f = result.failure
    if (f.kind !== 'http') throw new Error(`Unexpected remote failure: ${f.kind}`)
    const fail = (message: string, errorCode: string): TestResult => ({
      success: false,
      message,
      errorCode,
      httpStatus: f.httpStatus,
    })
    const rateLimited = (errorCode: string): TestResult => ({
      ...fail('github.rateLimited', errorCode),
      rateLimitInfo: f.rateLimitInfo,
    })
    if (result.stage === 'user') {
      // 認証確認
      // GitLab のトークンには有効期限がある（最長 1 年）ので、期限切れの可能性も添える（§3.4）
      if (f.httpStatus === 401) {
        return fail(gitlab ? 'settings.gitlab.invalidToken' : 'github.invalidToken', 'E-3002')
      }
      if (isRateLimitedFailure(f)) return rateLimited('E-3003')
      return fail('github.userFetchFailed', 'E-3004')
    }
    // リポジトリ参照確認
    // トークンの権限不足（GitLab の 403 `insufficient_granular_scope`）は固定文言でマニュアルへ誘導する（権限名は出さない）
    if (f.insufficientScope) return fail('settings.gitlab.scopeMissing', 'E-3008')
    // GitLab は見えないプロジェクトにも 404 を返す（権限が無いのか、無いのかを区別できない。§3.4）。
    // プロジェクトが読めたあとのツリーの 404 はプロジェクトの有無を意味しないので、以前の文言のまま（§4.14）
    if (f.httpStatus === 404) {
      const projectMissing = gitlab && result.step !== 'tree'
      return fail(
        projectMissing ? 'github.repoNotFoundOrNoAccess' : 'github.repoNotFound',
        'E-3005'
      )
    }
    if (isRateLimitedFailure(f)) return rateLimited('E-3006')
    // GitLab のツリーの 401 も、トークンが無効か期限切れ（GitLab の 401 は認証の失敗だけ。Pull の 401 と揃える。§4.14）
    if (f.httpStatus === 401) {
      return fail(gitlab ? 'settings.gitlab.invalidToken' : 'github.noPermission', 'E-3007')
    }
    return fail('github.repoFetchFailed', 'E-3008')
  } catch (error) {
    console.error('GitHub test error:', error)
    return { success: false, message: 'github.networkError', errorCode: 'E-3009' }
  }
}

/**
 * アーカイブ用のPull結果
 */
export interface ArchivePullResult {
  success: boolean
  message: string
  notes: Note[]
  leaves: Leaf[]
  metadata: Metadata
  rateLimitInfo?: RateLimitInfo
  /** エラー発生箇所を特定するための一意コード（例: E-4001） */
  errorCode?: string
  /** HTTPレスポンスのステータスコード（レスポンスが取得できた場合のみ） */
  httpStatus?: number
  /** 読み込んだコミットの SHA（空リポジトリでは undefined） */
  commitSha?: string
  /**
   * リモートの archive の metadata.json が壊れていたので初期値で読んだ（#394）。壊れていたときだけ付く。
   * この経路は端末にキャッシュが無いときだけ走るので、引き継ぐ手元の構造は無い（初期値）。警告トーストを出す
   */
  metadataRepaired?: true
}

/**
 * アーカイブPullオプション
 */
export interface ArchivePullOptions {
  /** 進捗報告コールバック: リーフ取得完了時に呼び出し（統計更新用） */
  onLeafFetched?: (leaf: Leaf) => void
  /** blob SHAキャッシュ: SHAをキーにしたLeafのMap（一致すればfetchスキップ） */
  cachedLeaves?: Map<string, Leaf>
  /**
   * 読むコミット（#332 D）。アーカイブは最後に同期したコミットで読む（Home と同じコミット）。
   * 未指定ならブランチ先頭を読む
   */
  commitSha?: string
}

/**
 * GitHubからアーカイブをPull（遅延ローディング用）
 *
 * Homeとは別にアーカイブのみを取得する。端末にアーカイブのキャッシュが無いまま
 * Archiveビューを開いた時に呼び出される（commitSha には最後に同期したコミットを渡す）。
 */
export async function pullArchive(
  settings: Settings,
  options: ArchivePullOptions = {}
): Promise<ArchivePullResult> {
  const defaultMetadata: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 0 }

  const validation = validateGitHubSettings(settings)
  if (!validation.valid) {
    return {
      success: false,
      message: validation.errorKey || 'github.networkError',
      notes: [],
      leaves: [],
      metadata: defaultMetadata,
      errorCode: 'E-4001',
    }
  }

  const remote = createSyncRemote(settings)

  try {
    // リポジトリ情報を取得
    const repoInfo = await remote.getRepoInfo({ cache: 'no-store' })
    if (repoInfo.kind === 'failed') {
      const f = repoInfo.failure
      if (f.kind !== 'http') throw new Error(`Unexpected remote failure: ${f.kind}`)
      const failure = repoInfoPullFailure(f, ARCHIVE_REPO_INFO_CODES, remote.id)
      return { ...failure, notes: [], leaves: [], metadata: defaultMetadata }
    }
    const defaultBranch = repoInfo.branch

    // ref → コミット → tree を読み、基準コミットを確定する（#332 A: 1 つのコミットに固定）
    const base = await resolvePullBase(remote, defaultBranch, ARCHIVE_PULL_CODES, options.commitSha)
    if (base.kind === 'failed') {
      return { ...base.failure, notes: [], leaves: [], metadata: defaultMetadata }
    }
    if (base.kind === 'empty') {
      return {
        success: true,
        message: 'github.pullOk',
        notes: [],
        leaves: [],
        metadata: defaultMetadata,
        commitSha: base.commitSha,
      }
    }
    const archiveCommitSha = base.commitSha

    // Home の Pull と同じ読み出し（コミット固定・metadata 失敗は失敗・本文取得の失敗は失敗）
    const plan = await prepareArchiveRead({
      remote,
      entries: base.entries,
      commitSha: archiveCommitSha,
      codes: ARCHIVE_PULL_CODES,
      options,
    })
    if ('failure' in plan)
      return { ...plan.failure, notes: [], leaves: [], metadata: defaultMetadata }
    const read = await plan.fetchLeaves()
    if ('failure' in read)
      return { ...read.failure, notes: [], leaves: [], metadata: defaultMetadata }

    return {
      success: true,
      message: 'github.pullOk',
      notes: read.content.notes,
      leaves: read.content.leaves,
      metadata: read.content.metadata,
      commitSha: archiveCommitSha,
      ...(plan.repaired ? { metadataRepaired: true as const } : {}),
    }
  } catch (error) {
    console.error('GitHub archive pull error:', error)
    return {
      success: false,
      message: 'github.networkError',
      notes: [],
      leaves: [],
      errorCode: 'E-4009',
      metadata: defaultMetadata,
    }
  }
}
