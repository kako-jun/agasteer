/**
 * 指定コミットのノート・リーフを読み出す（競合時の3方向マージ用・#321）
 *
 * 通常の Pull（pull-base.ts）は、ブランチの ref で得たコミットに tree と本文を固定して読む（#332 A）。
 * ここは任意のコミット（競合の比較では、共通の基準＝最後に同期したコミットと、リモート HEAD）を
 * 起点に、commit → tree → metadata.json → 本文 blob をすべて SHA 指定で読む
 * （SHA 指定の内容は変わらない）。Pull との違いは、基準コミットを呼び出し側が指定することと、
 * ストアに触れないこと。
 *
 * ストアや IndexedDB には一切触れない（読み出し専用）。
 */

import type { Leaf, Metadata, Note, Settings } from '../../types'
import { NOTES_PATH, NOTES_METADATA_PATH, ARCHIVE_PATH, ARCHIVE_METADATA_PATH } from './paths'
import { normalizePulledMetadata } from './metadata'
import {
  createSyncRemote,
  isRateLimitedFailure,
  type BlobScope,
  type ReadBlobResult,
  type RemoteFailure,
} from '../remote'
import { runWithConcurrency, validateGitHubSettings } from './http'
import { buildLeafFromTarget, buildWorldStructure, type TreeEntry } from './pull-map'

const BLOB_FETCH_CONCURRENCY = 10

export interface WorldData {
  notes: Note[]
  leaves: Leaf[]
  metadata: Metadata
}

export type CommitSnapshotErrorReason =
  /** コミットが見つからない（履歴が書き換えられた等） */
  | 'notFound'
  /** tree が大きすぎて一度に読めない */
  | 'truncated'
  /** metadata.json が壊れている */
  | 'metadataInvalid'
  | 'rateLimited'
  /** options.signal で打ち切られた（比較の時間上限） */
  | 'timeout'
  /** 通信失敗・その他の HTTP エラー */
  | 'network'

export type CommitSnapshotResult =
  | {
      status: 'success'
      commitSha: string
      home: WorldData
      /** includeArchive=false のときは undefined */
      archive?: WorldData
      /**
       * metadata.json に ID が無いノート/リーフがあった（アプリ外で追加されたファイル等）。
       * そのノート/リーフの ID は読むたびに変わるため、別コミットとの対応づけに使えない。
       */
      hasUntrackedEntries: boolean
    }
  | { status: 'error'; reason: CommitSnapshotErrorReason; httpStatus?: number }

export interface FetchCommitSnapshotOptions {
  includeArchive: boolean
  /**
   * blob SHA → 本文。手元で分かっている本文（ローカルの本文から計算した SHA）を渡すと
   * 取得を省く。取得した本文もここに書き足すので、同じ Map を複数のコミットで共有すると
   * 同じ blob を2回取らない。
   */
  contentCache: Map<string, string>
  /** 打ち切り用（比較の時間上限）。abort されたら `timeout` を返す */
  signal?: AbortSignal
}

class SnapshotFetchError extends Error {
  constructor(
    readonly reason: CommitSnapshotErrorReason,
    readonly httpStatus?: number
  ) {
    super(reason)
  }
}

/** 読み出しの失敗を、比較の失敗の理由にして投げる（レート制限 → 404/422 → その他の HTTP エラーの順） */
function throwFor(failure: RemoteFailure): never {
  if (failure.kind === 'http') {
    if (isRateLimitedFailure(failure))
      throw new SnapshotFetchError('rateLimited', failure.httpStatus)
    if (failure.httpStatus === 404 || failure.httpStatus === 422) {
      throw new SnapshotFetchError('notFound', failure.httpStatus)
    }
    throw new SnapshotFetchError('network', failure.httpStatus)
  }
  if (failure.kind === 'truncated') throw new SnapshotFetchError('truncated')
  throw new SnapshotFetchError('notFound')
}

/**
 * コミット SHA を指定して、そのコミット時点のノート・リーフを読み出す。
 */
export async function fetchCommitSnapshot(
  settings: Settings,
  commitSha: string,
  options: FetchCommitSnapshotOptions
): Promise<CommitSnapshotResult> {
  if (!validateGitHubSettings(settings).valid) {
    return { status: 'error', reason: 'network' }
  }
  const remote = createSyncRemote(settings)
  const extras = { signal: options.signal }
  const cache = options.contentCache

  // `read` を渡せば、その窓口で本文を読む（リーフ。#382）。渡さなければ単発の `readBlob`（metadata.json）
  const fetchBlobText = async (
    sha: string,
    read: () => Promise<ReadBlobResult> = () => remote.readBlob(sha, extras)
  ): Promise<string> => {
    const cached = cache.get(sha)
    if (cached !== undefined) return cached
    const blob = await read()
    // 応答の本文が読めない（malformed）は、比較の失敗の理由を持たない一般の例外にする
    // （metadata.json なら metadataInvalid、本文なら network になる）
    if (blob.kind === 'failed') {
      if (blob.failure.kind === 'malformed') throw new Error('blob response is malformed')
      throwFor(blob.failure)
    }
    const text = new TextDecoder().decode(blob.bytes)
    cache.set(sha, text)
    return text
  }

  try {
    const tree = await remote.readTree(commitSha, {
      ...extras,
      purpose: 'compare',
    })
    if (tree.kind === 'failed') throwFor(tree.failure)
    const entries = (tree.kind === 'ready' ? (tree.entries as TreeEntry[] | null) : null) ?? []

    let hasUntrackedEntries = false
    const markUntracked = () => {
      hasUntrackedEntries = true
      return crypto.randomUUID()
    }

    const readWorld = async (
      basePath: string,
      metadataPath: string,
      scope: BlobScope
    ): Promise<WorldData> => {
      let metadata: Metadata = { version: 1, notes: {}, leaves: {}, pushCount: 0 }
      const metadataEntry = entries.find((e) => e.type === 'blob' && e.path === metadataPath)
      if (metadataEntry) {
        try {
          metadata = normalizePulledMetadata(JSON.parse(await fetchBlobText(metadataEntry.sha)))
        } catch (e) {
          if (e instanceof SnapshotFetchError) throw e
          throw new SnapshotFetchError('metadataInvalid')
        }
      }
      const { notes, leafTargets } = buildWorldStructure({
        entries,
        basePath,
        metadata,
        idGenerator: markUntracked,
      })
      // 本文を読む窓口（GitHub は今の `readBlob` のまま。GitLab は取る本文が多ければまとめ取り）。
      // 429 では待たない: 比較には 20 秒の時間上限（MERGE_COMPARE_TIMEOUT_MS）があり、60 秒の待ちは
      // 必ず打ち切りに負けて `rateLimited` が `timeout` に変わるので、すぐ `rateLimited` にする（#382）
      const batch = await remote.openBlobBatch(
        {
          commitSha,
          scope,
          files: leafTargets
            .filter((t) => !cache.has(t.entry.sha))
            .map((t) => ({ path: t.entry.path, sha: t.entry.sha })),
          waitOnRateLimit: false,
        },
        extras
      )
      const leaves = await runWithConcurrency(leafTargets, BLOB_FETCH_CONCURRENCY, async (t) => {
        const file = { path: t.entry.path, sha: t.entry.sha }
        return buildLeafFromTarget(
          t,
          await fetchBlobText(t.entry.sha, () => batch.readBytes(file)),
          t.entry.sha
        )
      })
      leaves.sort((a, b) => a.order - b.order)
      return { notes, leaves, metadata }
    }

    const home = await readWorld(NOTES_PATH, NOTES_METADATA_PATH, 'notes')
    const archive = options.includeArchive
      ? await readWorld(ARCHIVE_PATH, ARCHIVE_METADATA_PATH, 'archive')
      : undefined
    return { status: 'success', commitSha, home, archive, hasUntrackedEntries }
  } catch (e) {
    if (options.signal?.aborted) return { status: 'error', reason: 'timeout' }
    if (e instanceof SnapshotFetchError) {
      return { status: 'error', reason: e.reason, httpStatus: e.httpStatus }
    }
    console.error('fetchCommitSnapshot failed:', e)
    return { status: 'error', reason: 'network' }
  }
}
