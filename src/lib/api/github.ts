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
import { postTreeWithRetry } from './github/create-tree'
import { encodeContent, decodeBase64ToString, decodeBase64ToBytes } from './github/encoding'
import { fetchGitHubContents, runWithConcurrency, validateGitHubSettings } from './github/http'
import { createHostingProvider } from './hosting'
import { getSyncBranch } from './github/sync-target'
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
  EMPTY_TREE_SHA,
  readPulledMetadata,
  resolvePullBase,
  type PullErrorCodes,
} from './github/pull-base'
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
  try {
    const response = await fetchGitHubContents(path, settings.repoName, settings.token)

    if (response.ok) {
      const data = await response.json()
      return data.sha
    }
    return null // ファイルが存在しない
  } catch (error) {
    console.error('SHA fetch error:', error)
    return null
  }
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

  const req = createHostingProvider(settings).putContents(
    settings.repoName,
    path,
    JSON.stringify(body)
  )

  try {
    const response = await fetch(req.url, req.init)

    if (response.ok) {
      return {
        success: true,
        message: 'github.pushOk',
      }
    } else {
      return {
        success: false,
        message: 'github.networkError',
      }
    }
  } catch {
    return {
      success: false,
      message: 'github.networkError',
    }
  }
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
}

/** #387: ref 更新の 422 が「Update is not a fast forward」か（本文の message に fast forward を含むか） */
async function isNotFastForwardBody(res: Response): Promise<boolean> {
  try {
    const body = await res.json()
    return typeof body?.message === 'string' && /fast[\s-]?forward/i.test(body.message)
  } catch {
    return false
  }
}

/**
 * Git Tree APIを使って全リーフを1コミットでPush
 *
 * .agasteer/notes/と.agasteer/archive/を完全に再構築することで削除・リネームを確実に処理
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

  const provider = createHostingProvider(settings)
  // Push は従来、全リクエストで Content-Type 付きの共有ヘッダを使っていた（GET にも付く）
  const pushExtras = { contentType: true }

  // POST /git/trees を再試行してよいかの判定に使う（#326）
  const pushStartedAt = Date.now()

  try {
    // ステージ5: repo / ref 取得（空リポジトリ初期化経路もここに含む）
    notifyStage(PUSH_STAGE_REFS)

    // 1. デフォルトブランチを取得
    const repoReq = provider.getRepo(settings.repoName, { ...pushExtras, cache: 'no-store' })
    const repoRes = await fetch(repoReq.url, repoReq.init)
    // レート制限チェック
    const repoRateLimit = parseRateLimitResponse(repoRes)
    if (repoRateLimit.isRateLimited) {
      return {
        success: false,
        message: 'github.rateLimited',
        rateLimitInfo: repoRateLimit,
        errorCode: 'E-1001',
        httpStatus: repoRes.status,
      }
    }
    if (!repoRes.ok) {
      return {
        success: false,
        message: 'github.repoFetchFailed',
        errorCode: 'E-1002',
        httpStatus: repoRes.status,
      }
    }
    const repoData = await repoRes.json()
    const branch = getSyncBranch(repoData.default_branch)

    // 2. 現在のブランチのHEADを取得
    // cache: 'no-store' は必須。キャッシュされたref値で push すると stale な parent の上に
    // 新 commit を作り、ref 更新が 422（非 fast-forward）で失敗し続ける（兄弟コミット量産）。
    const refReq = provider.getRef(settings.repoName, branch, { ...pushExtras, cache: 'no-store' })
    const refRes = await fetch(refReq.url, refReq.init)
    // レート制限チェック
    const refRateLimit = parseRateLimitResponse(refRes)
    if (refRateLimit.isRateLimited) {
      return {
        success: false,
        message: 'github.rateLimited',
        rateLimitInfo: refRateLimit,
        errorCode: 'E-1003',
        httpStatus: refRes.status,
      }
    }

    // 空のリポジトリかどうか（ブランチがまだない場合）
    // 404: ブランチが存在しない
    // 409: Conflict - Git Repository is empty（GitHub APIの仕様）
    const wasEmptyRepo = refRes.status === 404 || refRes.status === 409
    let currentCommitSha: string | null = null
    let baseTreeSha: string | null = null

    // 空のリポジトリの場合、Contents APIで最初のファイルを作成
    // Git Data API（Blob/Tree/Commit）は空リポジトリでは動作しないため
    if (wasEmptyRepo) {
      const initReq = provider.putContents(
        settings.repoName,
        '.gitkeep',
        JSON.stringify({
          message: 'Initialize repository',
          content: '', // 空ファイル（Base64）
        })
      )
      const initRes = await fetch(initReq.url, initReq.init)
      if (!initRes.ok) {
        return {
          success: false,
          message: 'github.treeCreateFailed',
          errorCode: 'E-1004',
          httpStatus: initRes.status,
        }
      }
      const initData = await initRes.json()
      currentCommitSha = initData.commit.sha
      baseTreeSha = initData.commit.tree.sha
    } else {
      if (!refRes.ok) {
        return {
          success: false,
          message: 'github.branchFetchFailed',
          errorCode: 'E-1005',
          httpStatus: refRes.status,
        }
      }
      const refData = await refRes.json()
      currentCommitSha = refData.object.sha

      // ステージ4: base commit / 現行 tree 取得
      // （空リポジトリ経路は初期化込みで「5」に含めるため、ここでのみ通知）
      notifyStage(PUSH_STAGE_BASE_TREE)

      // 3. 現在のコミットを取得してTreeのSHAを取得
      const commitReq = provider.getCommit(settings.repoName, currentCommitSha!, pushExtras)
      const commitRes = await fetch(commitReq.url, commitReq.init)
      // レート制限チェック
      const commitRateLimit = parseRateLimitResponse(commitRes)
      if (commitRateLimit.isRateLimited) {
        return {
          success: false,
          message: 'github.rateLimited',
          rateLimitInfo: commitRateLimit,
          errorCode: 'E-1006',
          httpStatus: commitRes.status,
        }
      }
      if (!commitRes.ok) {
        return {
          success: false,
          message: 'github.commitFetchFailed',
          errorCode: 'E-1007',
          httpStatus: commitRes.status,
        }
      }
      const commitData = await commitRes.json()
      baseTreeSha = commitData.tree.sha
    }

    // 4. 既存ツリーを取得（空リポジトリの場合はスキップ）
    const preserveItems: Array<{ path: string; mode: string; type: string; sha: string }> = []
    const existingNotesFiles = new Map<string, string>() // path -> sha (for .agasteer/notes/)
    const existingArchiveFiles = new Map<string, string>() // path -> sha (for .agasteer/archive/)

    // 空 tree の取得は 404 になり得る。保持するファイルは無いので、取得せず続行する（#326）
    if (baseTreeSha && baseTreeSha !== EMPTY_TREE_SHA) {
      const existingTreeReq = provider.getTree(
        settings.repoName,
        baseTreeSha,
        { recursive: true },
        pushExtras
      )
      const existingTreeRes = await fetch(existingTreeReq.url, existingTreeReq.init)
      // レート制限チェック
      const existingTreeRateLimit = parseRateLimitResponse(existingTreeRes)
      if (existingTreeRateLimit.isRateLimited) {
        return {
          success: false,
          message: 'github.rateLimited',
          rateLimitInfo: existingTreeRateLimit,
          errorCode: 'E-1008',
          httpStatus: existingTreeRes.status,
        }
      }
      // #326: 既存ツリーが読めないまま続行すると、保持対象が空の tree になり
      // .agasteer/ 以外のファイルや未ロードのアーカイブが消えるので、ここで中止する
      const treeFetchFailed: SaveResult = {
        success: false,
        message: 'github.treeFetchFailed',
        errorCode: 'E-1019',
        httpStatus: existingTreeRes.status,
      }
      if (!existingTreeRes.ok) return treeFetchFailed
      const existingTreeData = await existingTreeRes.json()
      if (existingTreeData.truncated) {
        throw new Error(
          'Repository tree is too large (truncated). Push aborted to prevent data loss.'
        )
      }
      if (!Array.isArray(existingTreeData.tree)) return treeFetchFailed
      const entries: { path: string; mode: string; type: string; sha: string }[] =
        existingTreeData.tree
      for (const entry of entries) {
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
    if (metadataJsonSha) {
      // metadata.jsonが既存treeに存在する → Blob APIで取得（同一commitから読み取り）
      const blobReq = provider.getBlob(settings.repoName, metadataJsonSha, pushExtras)
      const blobRes = await fetch(blobReq.url, blobReq.init)
      if (!blobRes.ok) {
        return {
          success: false,
          message: 'github.metadataFetchFailed',
          errorCode: 'E-1009',
          httpStatus: blobRes.status,
        }
      }
      let metadataBytes: Uint8Array | undefined
      try {
        const blobData = await blobRes.json()
        metadataBytes = decodeBase64ToBytes(blobData.content)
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
    const archiveMetadataJsonSha = existingArchiveFiles.get(ARCHIVE_METADATA_PATH)
    if (archiveMetadataJsonSha) {
      try {
        const blobReq = provider.getBlob(settings.repoName, archiveMetadataJsonSha, pushExtras)
        const blobRes = await fetch(blobReq.url, blobReq.init)
        if (blobRes.ok) {
          const blobData = await blobRes.json()
          const decoded = decodeBase64ToString(blobData.content)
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

    // ステージ3: 新 tree 作成 = 本文アップロード（支配的に重い）
    notifyStage(PUSH_STAGE_UPLOAD)

    // 6. 新しいTreeを作成（base_treeなし、全ファイルを明示的に指定）
    // 422 は同じ内容で 1 回だけ送り直す（#326）
    const newTreeRes = await postTreeWithRetry(
      provider.createTree(settings.repoName, JSON.stringify({ tree: treeItems })),
      pushStartedAt
    )
    // レート制限チェック
    const newTreeRateLimit = parseRateLimitResponse(newTreeRes)
    if (newTreeRateLimit.isRateLimited) {
      return {
        success: false,
        message: 'github.rateLimited',
        rateLimitInfo: newTreeRateLimit,
        errorCode: 'E-1011',
        httpStatus: newTreeRes.status,
      }
    }
    if (!newTreeRes.ok) {
      return {
        success: false,
        message: 'github.treeCreateFailed',
        errorCode: 'E-1012',
        httpStatus: newTreeRes.status,
      }
    }
    const newTreeData = await newTreeRes.json()
    const newTreeSha = newTreeData.sha

    // ステージ2: commit 作成
    notifyStage(PUSH_STAGE_COMMIT)

    // 7. 新しいコミットを作成
    // 空リポジトリの場合はparentsを空配列にする（初回コミット）
    const newCommitReq = provider.createCommit(
      settings.repoName,
      JSON.stringify({
        message: 'Agasteer pushed notes',
        tree: newTreeSha,
        parents: currentCommitSha ? [currentCommitSha] : [],
        committer: {
          name: 'agasteer',
          email: 'agasteer@users.noreply.github.com',
        },
        author: {
          name: 'agasteer',
          email: 'agasteer@users.noreply.github.com',
        },
      })
    )
    const newCommitRes = await fetch(newCommitReq.url, newCommitReq.init)
    // レート制限チェック
    const newCommitRateLimit = parseRateLimitResponse(newCommitRes)
    if (newCommitRateLimit.isRateLimited) {
      return {
        success: false,
        message: 'github.rateLimited',
        rateLimitInfo: newCommitRateLimit,
        errorCode: 'E-1013',
        httpStatus: newCommitRes.status,
      }
    }
    if (!newCommitRes.ok) {
      return {
        success: false,
        message: 'github.commitCreateFailed',
        errorCode: 'E-1014',
        httpStatus: newCommitRes.status,
      }
    }
    const newCommitData = await newCommitRes.json()
    const newCommitSha = newCommitData.sha

    // ステージ1: ref 更新（着地）
    notifyStage(PUSH_STAGE_FINALIZE)

    // 8. ブランチのリファレンスを更新（fast-forward のみ。#387）
    // force を使わない: 読んでから送るまでの間に他の端末が先に着地していたら 422 で拒否され、
    // 先着の編集を黙って消さずに済む（呼び出し側が取得し直して再マージする）。
    // Push は毎回 ref の現在の先端を親にするので、通常は fast-forward になる。
    // Contents APIで初期化した場合もブランチは既に存在するのでPATCHで更新
    const updateRefReq = provider.updateRef(
      settings.repoName,
      branch,
      JSON.stringify({
        sha: newCommitSha,
      })
    )
    const updateRefRes = await fetch(updateRefReq.url, updateRefReq.init)
    // レート制限チェック
    const updateRefRateLimit = parseRateLimitResponse(updateRefRes)
    if (updateRefRateLimit.isRateLimited) {
      return {
        success: false,
        message: 'github.rateLimited',
        rateLimitInfo: updateRefRateLimit,
        errorCode: 'E-1015',
        httpStatus: updateRefRes.status,
      }
    }
    if (!updateRefRes.ok) {
      // #387: 非 fast-forward の 422 は「同時 Push で負けた」競合。本文の文言で判別し、
      // 判別できなければ（文言が変わった・本文が読めない）従来の一般エラーに倒す（データは消えない）
      if (updateRefRes.status === 422 && (await isNotFastForwardBody(updateRefRes))) {
        return {
          success: false,
          message: 'github.pushRaced',
          errorCode: 'E-1016',
          httpStatus: 422,
          raced: true,
          parentSha: currentCommitSha ?? undefined,
        }
      }
      return {
        success: false,
        message: 'github.branchUpdateFailed',
        errorCode: 'E-1016',
        httpStatus: updateRefRes.status,
      }
    }

    // #317: 診断ログ用に ref を読み直して PATCH した SHA と照合（記録専用・await しない）
    void recordRefVerification(settings.repoName, settings.token, branch, newCommitSha)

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
    console.error('GitHub Tree API error:', error)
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

  const provider = createHostingProvider(settings)

  try {
    const repoReq = provider.getRepo(settings.repoName, { cache: 'no-store' })
    const repoRes = await fetch(repoReq.url, repoReq.init)
    if (repoRes.status === 404) {
      return {
        success: false,
        message: 'github.repoNotFound',
        notes: [],
        leaves: [],
        metadata: defaultMetadata,
        errorCode: 'E-2001',
        httpStatus: repoRes.status,
      }
    }
    // レート制限チェック
    const repoRateLimit = parseRateLimitResponse(repoRes)
    if (repoRateLimit.isRateLimited) {
      return {
        success: false,
        message: 'github.rateLimited',
        notes: [],
        leaves: [],
        metadata: defaultMetadata,
        rateLimitInfo: repoRateLimit,
        errorCode: 'E-2002',
        httpStatus: repoRes.status,
      }
    }
    if (repoRes.status === 401) {
      return {
        success: false,
        message: 'github.noPermission',
        notes: [],
        leaves: [],
        metadata: defaultMetadata,
        errorCode: 'E-2003',
        httpStatus: repoRes.status,
      }
    }
    if (!repoRes.ok) {
      return {
        success: false,
        message: 'github.repoFetchFailed',
        notes: [],
        leaves: [],
        metadata: defaultMetadata,
        errorCode: 'E-2004',
        httpStatus: repoRes.status,
      }
    }

    const repoData = await repoRes.json()
    const defaultBranch = getSyncBranch(repoData.default_branch)

    // ref → コミット → tree を読み、Pull の基準コミットを確定する（#332 A: 1 つのコミットに固定）
    const base = await resolvePullBase(settings.repoName, defaultBranch, provider, HOME_PULL_CODES)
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
      const read = await readPulledMetadata(
        settings.repoName,
        provider,
        metadataEntry,
        HOME_PULL_CODES
      )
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
        repoName: settings.repoName,
        provider,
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

    // リーフを並列取得（コールバック付き）
    // 失敗したリーフのパスを追跡
    const failedLeafPaths: string[] = []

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

        const contentRes = await fetchGitHubContents(
          target.entry.path,
          settings.repoName,
          settings.token,
          { raw: true, ref: pullCommitSha }
        )
        if (!contentRes.ok) {
          // 失敗を記録
          failedLeafPaths.push(target.relativePath)
          console.error(
            `Failed to fetch leaf: ${target.relativePath} (status: ${contentRes.status})`
          )
          return null
        }
        const content = await contentRes.text()

        const leaf = buildLeafFromTarget(target, content, target.entry.sha)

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
        message: 'github.pullIncomplete',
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

/** #360 T37: fetchRemoteHeadSha の失敗結果に添える HTTP ステータスとレート制限情報 */
function headShaFailureExtra(
  res: Response,
  stage: HeadShaStage
): {
  httpStatus: number
  stage: HeadShaStage
  rateLimitInfo?: RateLimitInfo
} {
  const rateLimitInfo = parseRateLimitResponse(res)
  return rateLimitInfo.isRateLimited
    ? { httpStatus: res.status, stage, rateLimitInfo }
    : { httpStatus: res.status, stage }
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
    const provider = createHostingProvider(settings)
    const repoReq = provider.getRepo(settings.repoName, { cache: 'no-store', ...abort })
    const repoRes = await fetch(repoReq.url, repoReq.init)
    if (!repoRes.ok) {
      // #360 T37: 中止時の文言の出し分け用に、HTTP ステータスとレート制限を添える
      const extra = headShaFailureExtra(repoRes, 'repo')
      if (repoRes.status === 401 || repoRes.status === 403)
        return { status: 'auth_error', ...extra }
      return { status: 'network_error', ...extra }
    }
    const repoData = await repoRes.json()
    const branch = getSyncBranch(repoData.default_branch)

    const refReq = provider.getRef(settings.repoName, branch, { cache: 'no-store', ...abort })
    const refRes = await fetch(refReq.url, refReq.init)
    if (refRes.status === 404 || refRes.status === 409) return { status: 'empty_repository' }
    if (refRes.status === 401 || refRes.status === 403) {
      return { status: 'auth_error', ...headShaFailureExtra(refRes, 'ref') }
    }
    if (!refRes.ok) return { status: 'network_error', ...headShaFailureExtra(refRes, 'ref') }

    const refData = await refRes.json()
    return { status: 'success', commitSha: refData.object.sha }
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
    const metadataRes = await fetchGitHubContents(
      NOTES_METADATA_PATH,
      settings.repoName,
      settings.token
    )

    // Phase 3: レスポンス解析・結果判定
    if (metadataRes.ok) {
      const metadataData = await metadataRes.json()
      if (metadataData.content) {
        const jsonText = decodeBase64ToString(metadataData.content)
        const parsed = JSON.parse(jsonText)
        return { status: 'success', pushCount: parsed.pushCount || 0 }
      }
    }

    // 404/409: 空リポジトリ、またはmetadata.jsonがまだない
    if (metadataRes.status === 404 || metadataRes.status === 409) {
      return { status: 'empty_repository' }
    }

    // 401/403: 認証エラー
    if (metadataRes.status === 401 || metadataRes.status === 403) {
      return { status: 'auth_error' }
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

  const provider = createHostingProvider(settings)

  try {
    // 認証確認
    const userReq = provider.getUser({ cache: 'no-store' })
    const userRes = await fetch(userReq.url, userReq.init)
    if (userRes.status === 401) {
      return {
        success: false,
        message: 'github.invalidToken',
        errorCode: 'E-3002',
        httpStatus: userRes.status,
      }
    }
    // レート制限チェック
    const userRateLimit = parseRateLimitResponse(userRes)
    if (userRateLimit.isRateLimited) {
      return {
        success: false,
        message: 'github.rateLimited',
        rateLimitInfo: userRateLimit,
        errorCode: 'E-3003',
        httpStatus: userRes.status,
      }
    }
    if (!userRes.ok) {
      return {
        success: false,
        message: 'github.userFetchFailed',
        errorCode: 'E-3004',
        httpStatus: userRes.status,
      }
    }

    // リポジトリ参照確認
    const repoReq = provider.getRepo(settings.repoName, { cache: 'no-store' })
    const repoRes = await fetch(repoReq.url, repoReq.init)
    if (repoRes.status === 404) {
      return {
        success: false,
        message: 'github.repoNotFound',
        errorCode: 'E-3005',
        httpStatus: repoRes.status,
      }
    }
    // レート制限チェック
    const repoRateLimit = parseRateLimitResponse(repoRes)
    if (repoRateLimit.isRateLimited) {
      return {
        success: false,
        message: 'github.rateLimited',
        rateLimitInfo: repoRateLimit,
        errorCode: 'E-3006',
        httpStatus: repoRes.status,
      }
    }
    if (repoRes.status === 401) {
      return {
        success: false,
        message: 'github.noPermission',
        errorCode: 'E-3007',
        httpStatus: repoRes.status,
      }
    }
    if (!repoRes.ok) {
      return {
        success: false,
        message: 'github.repoFetchFailed',
        errorCode: 'E-3008',
        httpStatus: repoRes.status,
      }
    }

    return { success: true, message: 'github.connectionOk' }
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

  const provider = createHostingProvider(settings)

  try {
    // リポジトリ情報を取得
    const repoReq = provider.getRepo(settings.repoName, { cache: 'no-store' })
    const repoRes = await fetch(repoReq.url, repoReq.init)
    if (repoRes.status === 404) {
      return {
        success: false,
        message: 'github.repoNotFound',
        notes: [],
        leaves: [],
        metadata: defaultMetadata,
        errorCode: 'E-4002',
        httpStatus: repoRes.status,
      }
    }
    const repoRateLimit = parseRateLimitResponse(repoRes)
    if (repoRateLimit.isRateLimited) {
      return {
        success: false,
        message: 'github.rateLimited',
        notes: [],
        leaves: [],
        metadata: defaultMetadata,
        rateLimitInfo: repoRateLimit,
        errorCode: 'E-4003',
        httpStatus: repoRes.status,
      }
    }
    if (!repoRes.ok) {
      return {
        success: false,
        message: 'github.repoFetchFailed',
        notes: [],
        leaves: [],
        metadata: defaultMetadata,
        errorCode: 'E-4004',
        httpStatus: repoRes.status,
      }
    }

    const repoData = await repoRes.json()
    const defaultBranch = getSyncBranch(repoData.default_branch)

    // ref → コミット → tree を読み、基準コミットを確定する（#332 A: 1 つのコミットに固定）
    const base = await resolvePullBase(
      settings.repoName,
      defaultBranch,
      provider,
      ARCHIVE_PULL_CODES,
      options.commitSha
    )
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
      repoName: settings.repoName,
      provider,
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
