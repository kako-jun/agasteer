/**
 * アーカイブの読み込み（副作用層・#332 D）
 *
 * アーカイブは Home と同じコミットの tree から読む。呼び出しは 2 通り:
 * - 通常の Pull（Home）: Home を読んだのと同じ tree・同じコミットから読み直す
 * - アーカイブを開く（端末にキャッシュが無いとき）: 最後に同期したコミットの tree から読む
 *
 * どちらも「1 つのコミットの完全な状態を全部読めた時だけ成功」（#332 A）。
 * metadata.json の取得失敗や本文の取得失敗は失敗にする。
 */

import type { Leaf, Metadata, Note } from '../../types'
import { ARCHIVE_PATH, ARCHIVE_METADATA_PATH } from './paths'
import type { SyncRemote } from '../remote'
import { runWithConcurrency } from './http'
import { buildLeafFromTarget, buildWorldStructure, type LeafTarget } from './pull-map'
import { carryOverLocalMetadata, type LocalStructure } from './pull-carry'
import {
  readPulledMetadata,
  type PullErrorCodes,
  type PullFailure,
  type PullTreeEntry,
} from './pull-base'

// コンテンツ取得を並列化する際の上限（Home の Pull と同じ）
const CONTENT_FETCH_CONCURRENCY = 10

export interface ArchiveContent {
  notes: Note[]
  leaves: Leaf[]
  metadata: Metadata
}

export interface ArchiveReadOptions {
  /** blob SHA キャッシュ: SHA をキーにした Leaf の Map（一致すれば本文の取得を省く） */
  cachedLeaves?: Map<string, Leaf>
  /** リーフ 1 件の取得が終わるたびに呼ばれる（統計の更新用） */
  onLeafFetched?: (leaf: Leaf) => void
  /** 手元のアーカイブのノート・リーフ。リモートの metadata.json が壊れているときに、ID・order・バッジを引き継ぐ（#394） */
  local?: LocalStructure
}

/** 本文の取得に失敗したリーフがある。コミットの完全な状態が読めていないので失敗 */
export interface ArchiveReadFailure {
  ok: false
  failure: PullFailure
}

export type ArchivePlan =
  | {
      ok: true
      /** 構造（ノート・metadata）。本文はまだ読んでいない */
      notes: Note[]
      metadata: Metadata
      /** リモートの metadata.json が壊れていて、手元の構造を引き継いだ（#394） */
      repaired: boolean
      /** 本文を全部読む。1 つでも失敗したら失敗 */
      fetchLeaves: () => Promise<{ ok: true; content: ArchiveContent } | ArchiveReadFailure>
    }
  | ArchiveReadFailure

function emptyMetadata(): Metadata {
  return { version: 1, notes: {}, leaves: {}, pushCount: 0 }
}

/** アーカイブが無い（tree に `.agasteer/archive/` が無い）ときの内容 */
export function emptyArchiveContent(): ArchiveContent {
  return { notes: [], leaves: [], metadata: emptyMetadata() }
}

/**
 * tree のエントリからアーカイブの構造（metadata.json とノート）を読み、本文を読む関数を返す。
 * metadata.json が tree にあるのに読めなければ失敗（既定値の成功にしない）。
 * 本文はコミットに固定して読むので、読んでいる間にブランチが進んでも別のコミットの本文は混ざらない。
 */
export async function prepareArchiveRead(params: {
  remote: SyncRemote
  entries: PullTreeEntry[]
  commitSha: string
  codes: PullErrorCodes
  options?: ArchiveReadOptions
}): Promise<ArchivePlan> {
  const { remote, entries, commitSha, codes, options } = params

  // アーカイブのパスのエントリが無ければ空
  if (!entries.some((e) => e.path.startsWith(`${ARCHIVE_PATH}/`))) {
    const empty = emptyArchiveContent()
    return {
      ok: true,
      notes: empty.notes,
      metadata: empty.metadata,
      repaired: false,
      fetchLeaves: async () => ({ ok: true, content: empty }),
    }
  }

  let metadata = emptyMetadata()
  let repaired = false
  const metadataEntry = entries.find((e) => e.type === 'blob' && e.path === ARCHIVE_METADATA_PATH)
  if (metadataEntry) {
    const read = await readPulledMetadata(remote, metadataEntry, codes)
    if ('failure' in read) return { ok: false, failure: read.failure }
    metadata = read.repaired ? carryOverLocalMetadata(options?.local, 'archive') : read.metadata
    repaired = read.repaired === true
  }

  const { notes, leafTargets } = buildWorldStructure({
    entries,
    basePath: ARCHIVE_PATH,
    metadata,
  })

  const fetchLeaves = async (): Promise<
    { ok: true; content: ArchiveContent } | ArchiveReadFailure
  > => {
    // 本文を読む窓口（#382。GitHub は今の 1 件ずつの取得のまま、GitLab はまとめ取りと 429 の待ち）
    const batch = await remote.openBlobBatch({
      commitSha,
      scope: 'archive',
      files: leafTargets
        .filter((t) => !options?.cachedLeaves?.get(t.entry.sha)?.content)
        .map((t) => ({ path: t.entry.path, sha: t.entry.sha })),
    })
    const failedLeafPaths: string[] = []
    // 権限不足の 403（GitLab だけ）で読めなかった本文があれば、その HTTP ステータス（#384）
    let scopeMissingStatus: number | undefined
    const leaves = await runWithConcurrency(
      leafTargets,
      CONTENT_FETCH_CONCURRENCY,
      async (target: LeafTarget) => {
        // blob SHA キャッシュ: SHA が一致すれば本文の取得を省く
        const cached = options?.cachedLeaves?.get(target.entry.sha)
        if (cached?.content) {
          const leaf = buildLeafFromTarget(target, cached.content, target.entry.sha)
          options?.onLeafFetched?.(leaf)
          return leaf
        }

        const content = await batch.readText({
          path: target.entry.path,
          sha: target.entry.sha,
        })
        if (content.kind === 'failed') {
          failedLeafPaths.push(target.relativePath)
          if (content.failure.kind === 'http' && content.failure.insufficientScope) {
            scopeMissingStatus = content.failure.httpStatus
          }
          console.error(
            `Failed to fetch archive leaf: ${target.relativePath} (status: ${
              'httpStatus' in content.failure ? content.failure.httpStatus : undefined
            })`
          )
          return null
        }
        const leaf = buildLeafFromTarget(target, content.text, target.entry.sha)
        options?.onLeafFetched?.(leaf)
        return leaf
      }
    )

    if (failedLeafPaths.length > 0) {
      console.error(
        `Archive pull incomplete: ${failedLeafPaths.length} leaves failed to fetch:`,
        failedLeafPaths
      )
      // 権限不足の 403（GitLab だけ）が混ざっていれば、E-4008 のまま文言だけマニュアルへの誘導にする（#384）
      if (scopeMissingStatus !== undefined) {
        return {
          ok: false,
          failure: {
            success: false,
            message: 'settings.gitlab.scopeMissing',
            errorCode: 'E-4008',
            httpStatus: scopeMissingStatus,
          },
        }
      }
      return {
        ok: false,
        failure: {
          success: false,
          message: 'github.pullIncomplete',
          errorCode: 'E-4008',
        },
      }
    }
    return {
      ok: true,
      content: { notes, leaves: leaves.sort((a, b) => a.order - b.order), metadata },
    }
  }

  return { ok: true, notes, metadata, repaired, fetchLeaves }
}
