/**
 * Pull / Push 競合時の、両方の変更の自動マージ（#321）
 *
 * - `analyzeConflictMerge`: 共通の基準（lastKnownCommitSha のコミット）・ローカル・
 *   リモート HEAD を比較し、マージ可能か / 競合の一覧 / 判定できない理由を返す。
 *   ストアは読むだけで書き換えない（比較失敗・キャンセル時に何も失われない）。
 * - `applyConflictMerge`: 比較時からリモートとローカルが変わっていないことを確かめてから、
 *   マージ結果をローカルに反映する。ベースラインと lastKnownCommitSha はリモートに
 *   揃えるので、ローカル側の変更は「リモートに対する未 Push の変更」として dirty で残る。
 *
 * マージ判定そのものは純粋関数 `sync/three-way-merge.ts` が担う。
 */

import type { Leaf, Metadata, Note, Settings, StaleCheckResult } from '../types'
import {
  notes,
  leaves,
  metadata,
  archiveNotes,
  archiveLeaves,
  archiveMetadata,
  isStructureDirty,
  isArchiveLoaded,
  lastKnownCommitSha,
  lastPulledPushCount,
  isStale,
  leftNote,
  leftLeaf,
  rightNote,
  rightLeaf,
  archiveLeafStatsStore,
  setLastPushedSnapshot,
  getArchiveBaseline,
  refreshDirtyState,
  syncLeafEditors,
  getComposingLeafIds,
} from '../stores'
import {
  saveNotes,
  saveLeaves,
  saveArchiveNotes,
  saveArchiveLeaves,
  setPersistedCacheBroken,
} from '../data'
import { getLocalCompleteness } from '../stores/local-completeness'
import { loadArchiveCacheIntoMemory } from '../archive-cache'
import {
  fetchRemoteHeadSha,
  fetchCommitSnapshot,
  type CommitSnapshotResult,
  type WorldData,
} from '../api'
import { calculateGitBlobSha } from '../api/github/sha'
import { isLeafSaveable, isNoteSaveable, PRIORITY_LEAF_ID, PRIORITY_LEAF_NAME } from '../utils'
import {
  mergeWorld,
  mergeWorldPreferRemote,
  worldOrderDiffers,
  sameWorldContent,
  type MergeConflict,
  type WorldSnapshot,
} from '../sync/three-way-merge'
import { MERGE_COMPARE_TIMEOUT_MS, MERGE_HEAD_CHECK_TIMEOUT_MS } from '../sync/constants'
import { getSyncTarget, type RepoKey } from '../sync/sync-target'
import { markLastKnownFromPull } from '../sync/last-known-origin'
import { appState, appActions } from '../app-state.svelte'

/** 自動マージしない理由（ダイアログに表示する） */
export type MergeUnavailableReason =
  /** リモートの状態を確認できなかった（stale 判定が check_failed 等） */
  | 'remoteStateUnknown'
  /**
   * ローカルの読み込み（Pull）が終わっていない。読み込み中と、Pull が完了していない内容
   * （欠けや、基準と別の時点の本文が混ざりうる）の両方
   */
  | 'localIncomplete'
  /** 手元がそろっている記録が無い（この記録を始める前からのキャッシュ。Pull が成功すれば解ける） */
  | 'completenessUnknown'
  /**
   * 手元のノートかリーフが丸ごと空で、共通の基準にはある。IndexedDB の読み出し失敗は空に
   * なるので、全削除として聞かずに反映しない
   */
  | 'localEmpty'
  /** 共通の基準（最後に同期したコミット）が無い・取得できない */
  | 'baseUnavailable'
  /** リモート HEAD の内容を取得できない */
  | 'remoteUnavailable'
  /** 共通の基準に、metadata.json に ID の無いファイルがある */
  | 'untracked'
  /** metadata.json が壊れていて読めない */
  | 'metadataInvalid'
  /**
   * ロード済みのアーカイブが共通の基準と別の時点の内容。アーカイブは最後に同期した
   * コミットで読むので通常は起きないが（安全網）、そのまま比べると、他の端末が消したものを
   * 「ローカルにある」と誤認して復活させるおそれがある
   */
  | 'archiveOutOfDate'
  /** 自動の試行が上限に達した（比較のたびに内容が変わる）。resolveConflict が使う */
  | 'keepsChanging'
  /** 比較の通信が時間内に終わらなかった */
  | 'timeout'
  /** tree が大きすぎる */
  | 'tooLarge'
  /** GitHub API の利用上限 */
  | 'rateLimited'
  /** 予期しないエラー */
  | 'failed'

export interface WorldConflict extends MergeConflict {
  world: 'home' | 'archive'
}

interface WorldPlan {
  merged: WorldSnapshot
  remote: WorldData
}

export interface AnalyzeOptions {
  /**
   * 「Pull で上書き」（#360 T27）。衝突した項目だけをリモートの状態にして、衝突として返さず
   * マージ可能な計画にする。比較できない（unavailable）ときは従来どおり判定不能のまま
   */
  preferRemote?: boolean
}

export interface MergePlan {
  /** preferRemote で、リモートの状態にした衝突の数（それ以外は 0） */
  overwritten: number
  /** 反映で手元の内容が変わる（リモートから取り込むものがある） */
  changesLocal: boolean
  /** 比較の基準のコミット。一度も同期していない端末（空のリモートを Pull 済み）は null＝空を基準にした（#360 T38） */
  baseSha: string | null
  remoteSha: string
  /** 比較に使ったローカルの内容（適用直前の変化検出用） */
  localFingerprint: string
  home: WorldPlan
  /** 比較時にアーカイブがロード済みだった場合のみ */
  archive?: WorldPlan
  /** 反映後の metadata（リモートの metadata ＋ Priority バッジの3方向マージ） */
  metadata: Metadata
}

export type MergeAnalysis =
  | { status: 'mergeable'; plan: MergePlan }
  | { status: 'conflicts'; conflicts: WorldConflict[] }
  | { status: 'unavailable'; reason: MergeUnavailableReason }

export type ApplyMergeResult =
  | { status: 'applied' }
  /**
   * 比較後にリモートが進んだ / ローカルが変わった。ストア・ベースライン・SHA は
   * 書き換えていない（IndexedDB はメモリの内容で保存し直してある）。再比較が必要（呼び出し元は resolveConflict）
   */
  | { status: 'changed'; side: 'remote' | 'local' }
  /**
   * ストア・ベースライン・SHA は書き換えていない。reason='remote': 反映前のリモート確認に
   * 失敗した / reason='save': IndexedDB への保存に失敗した（IndexedDB はメモリの内容で
   * ベストエフォートに保存し直してある）
   */
  | { status: 'failed'; reason: 'remote' | 'save' }

interface LocalSide {
  home: WorldSnapshot
  archive?: WorldSnapshot
  fingerprint: string
}

/** Push 対象と同じ基準（保存対象のノート/リーフ）でローカルの内容を取り出す */
function readLocal(): LocalSide {
  const saveableNotes = notes.value.filter((n) => isNoteSaveable(n))
  const saveableLeaves = leaves.value.filter((l) => isLeafSaveable(l, saveableNotes))
  const home: WorldSnapshot = JSON.parse(
    JSON.stringify({ notes: saveableNotes, leaves: saveableLeaves })
  )
  const archive: WorldSnapshot | undefined = isArchiveLoaded.value
    ? JSON.parse(JSON.stringify({ notes: archiveNotes.value, leaves: archiveLeaves.value }))
    : undefined
  const priorityBadge = priorityBadgeKey(metadata.value)
  return { home, archive, fingerprint: JSON.stringify({ home, archive, priorityBadge }) }
}

function snapshotReason(reason: string, side: 'base' | 'remote'): MergeUnavailableReason {
  switch (reason) {
    case 'truncated':
      return 'tooLarge'
    case 'rateLimited':
      return 'rateLimited'
    case 'metadataInvalid':
      return 'metadataInvalid'
    case 'timeout':
      return 'timeout'
    case 'notFound':
      return side === 'base' ? 'baseUnavailable' : 'remoteUnavailable'
    default:
      return side === 'base' ? 'baseUnavailable' : 'remoteUnavailable'
  }
}

/** 空のリモートを表す基準（ノート・リーフなし、既定の metadata）。一度も同期していない端末の比較に使う（#360 T38） */
function emptyWorldData(): WorldData {
  return { notes: [], leaves: [], metadata: { version: 1, notes: {}, leaves: {}, pushCount: 0 } }
}

function priorityBadgeKey(meta: Metadata | undefined): string {
  const p = meta?.leaves?.[PRIORITY_LEAF_ID]
  return `${p?.badgeIcon ?? ''}|${p?.badgeColor ?? ''}`
}

/**
 * Priority（仮想リーフ）のバッジは metadata にだけ保存される。片側だけが変えていれば
 * その側を採り、双方が別の値に変えていれば競合（他のバッジと同じ方針）。
 */
function mergeMetadata(
  base: Metadata,
  local: Metadata,
  remote: Metadata
): { metadata: Metadata; priorityBadgeConflict: boolean } {
  const result: Metadata = JSON.parse(JSON.stringify(remote))
  const b = priorityBadgeKey(base)
  const l = priorityBadgeKey(local)
  const r = priorityBadgeKey(remote)
  if (l !== b && r !== b && l !== r) {
    return { metadata: result, priorityBadgeConflict: true }
  }
  if (l !== b) {
    const localPriority = local.leaves?.[PRIORITY_LEAF_ID]
    if (localPriority) {
      result.leaves[PRIORITY_LEAF_ID] = { ...localPriority }
    } else {
      delete result.leaves[PRIORITY_LEAF_ID]
    }
  }
  return { metadata: result, priorityBadgeConflict: false }
}

/**
 * 自動マージできるかの比較。
 */
export async function analyzeConflictMerge(
  staleResult: StaleCheckResult | undefined,
  settings: Settings,
  options: AnalyzeOptions = {}
): Promise<MergeAnalysis> {
  // 通信が返らないまま Push preflight のロックが解けない経路を作らない: 上限で打ち切り、
  // fetch 側が abort に応じない場合も race で必ず抜ける
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<MergeAnalysis>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve({ status: 'unavailable', reason: 'timeout' })
    }, MERGE_COMPARE_TIMEOUT_MS)
  })
  try {
    return await Promise.race([analyze(staleResult, settings, controller.signal, options), timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function analyze(
  staleResult: StaleCheckResult | undefined,
  settings: Settings,
  signal: AbortSignal,
  options: AnalyzeOptions
): Promise<MergeAnalysis> {
  const preferRemote = options.preferRemote === true
  // 比べる2つのコミット。stale ならリモート HEAD と最後に同期したコミット、
  // up_to_date（起動時の未 Push 確認など、リモートは進んでいないがローカルに変更がある）なら
  // 両方とも最後に同期したコミット（＝ローカルの変更だけが取り込まれる）
  if (!staleResult || staleResult.status === 'check_failed') {
    return { status: 'unavailable', reason: 'remoteStateUnknown' }
  }
  const baseSha =
    staleResult.status === 'stale' ? staleResult.localCommitSha : lastKnownCommitSha.value
  // #360 T38: 一度も同期していない（SHA が null）stale でも、手元が完全（null のまま完全になるのは
  // 空のリポの Pull 成功だけ）なら、基準は「空」と分かっている。空を基準に比べる
  // （これが無いと、手元のノートをリモートへ足す道が無くなる）。完全でなければ基準が無い扱い。
  // 前提: 「SHA が null のまま complete」になるのは、空のリポの Pull 成功だけ（Push の成功と、
  // 中身のあるリポの Pull は SHA を入れる）。この前提が破れても（例: 実は基準が空でなかった）、
  // 起きるのは「リモートの削除が手元に反映されず、手元の項目が残る」だけで、手元・リモートの
  // データは失われない（手元にあるものは常に残し、基準が空なので手元の削除も起きない）
  const emptyBase =
    !baseSha && staleResult.status === 'stale' && getLocalCompleteness() === 'complete'
  if (!baseSha && !emptyBase) return { status: 'unavailable', reason: 'baseUnavailable' }
  let remoteSha: string
  if (staleResult.status === 'stale') remoteSha = staleResult.remoteCommitSha
  else if (baseSha) remoteSha = baseSha
  else return { status: 'unavailable', reason: 'baseUnavailable' }

  try {
    // 欠けは削除として確認できるが、途中の Pull の内容には基準より新しい本文が混ざる。
    // それは「手元の編集」に見え、削除が無くてもリモートを黙って巻き戻すので、マージしない
    const completeness = getLocalCompleteness()
    if (
      !appState.isFirstPriorityFetched ||
      appState.loadingLeafIds.size > 0 ||
      completeness === 'incomplete'
    ) {
      return { status: 'unavailable', reason: 'localIncomplete' }
    }
    if (completeness === 'unknown') {
      return { status: 'unavailable', reason: 'completenessUnknown' }
    }
    // アーカイブを使っている端末（キャッシュが空でない）は、キャッシュをメモリに読んでから比べる
    // （通信しない）。読まずに比べると、未 Push のアーカイブ移動が home の削除に見える。
    // 別リポのキャッシュを読みかねない状態（リポ切替の保留中）では比べない
    if ((await loadArchiveCacheIntoMemory()) === 'blocked') {
      return { status: 'unavailable', reason: 'failed' }
    }
    const local = readLocal()
    // ローカルの本文から blob SHA を計算しておけば、変わっていない本文は取得を省ける
    const contentCache = new Map<string, string>()
    const localLeaves = [...local.home.leaves, ...(local.archive?.leaves ?? [])]
    await Promise.all(
      localLeaves.map(async (leaf) => {
        contentCache.set(await calculateGitBlobSha(leaf.content), leaf.content)
      })
    )
    const includeArchive = local.archive !== undefined
    // baseSha が無いのは emptyBase のときだけ（上で、それ以外は判定不能にしている）
    const base: CommitSnapshotResult = !baseSha
      ? {
          status: 'success',
          // 空の基準にはコミットが無い。この値は使われない（plan.baseSha には null を入れる）
          commitSha: '',
          home: emptyWorldData(),
          archive: includeArchive ? emptyWorldData() : undefined,
          hasUntrackedEntries: false,
        }
      : await fetchCommitSnapshot(settings, baseSha, {
          includeArchive,
          contentCache,
          signal,
        })
    if (base.status === 'error') {
      return { status: 'unavailable', reason: snapshotReason(base.reason, 'base') }
    }
    if (base.hasUntrackedEntries) return { status: 'unavailable', reason: 'untracked' }
    if (
      (local.home.notes.length === 0 && base.home.notes.length > 0) ||
      (local.home.leaves.length === 0 && base.home.leaves.length > 0)
    ) {
      return { status: 'unavailable', reason: 'localEmpty' }
    }
    // ロード済みアーカイブの出どころが base コミットかを確かめる（安全網）。ベースラインが
    // base のアーカイブと違うなら、ローカルのアーカイブを base からの変更として比べられない
    // （判定不能にする）。端末のキャッシュから読んだアーカイブは、ベースラインに未 Push の
    // 編集が入っていて（exact でない）一致で確かめられないが、キャッシュは常に最後に同期した
    // コミットの内容 ＋ 編集なので、home と同じく基準として扱う
    if (includeArchive) {
      const archiveBaseline = getArchiveBaseline()
      if (
        !base.archive ||
        (archiveBaseline.exact && !sameWorldContent(archiveBaseline, base.archive))
      ) {
        return { status: 'unavailable', reason: 'archiveOutOfDate' }
      }
    }
    // up_to_date のときは base とリモートが同じコミットなので読み出しを使い回す
    const remote =
      remoteSha === baseSha
        ? base
        : await fetchCommitSnapshot(settings, remoteSha, {
            includeArchive,
            contentCache,
            signal,
          })
    if (remote.status === 'error') {
      return { status: 'unavailable', reason: snapshotReason(remote.reason, 'remote') }
    }

    // preferRemote: 衝突した項目だけリモートの状態にした結果にする（衝突は返さない）
    const mergeOne = (b: WorldSnapshot, l: WorldSnapshot, r: WorldSnapshot) =>
      preferRemote ? mergeWorldPreferRemote(b, l, r) : mergeWorld(b, l, r)
    const homeResult = mergeOne(base.home, local.home, remote.home)
    const archiveResult =
      local.archive && base.archive && remote.archive
        ? mergeOne(base.archive, local.archive, remote.archive)
        : undefined

    const mergedMetadata = mergeMetadata(base.home.metadata, metadata.value, remote.home.metadata)
    const conflicts: WorldConflict[] = [
      ...homeResult.conflicts.map((c) => ({ ...c, world: 'home' as const })),
      ...(archiveResult?.conflicts ?? []).map((c) => ({ ...c, world: 'archive' as const })),
    ]
    // preferRemote のとき mergedMetadata はリモートの値（衝突なら手元のバッジを採らない）
    if (mergedMetadata.priorityBadgeConflict && !preferRemote) {
      conflicts.push({
        world: 'home',
        kind: 'attribute',
        target: 'leaf',
        path: PRIORITY_LEAF_NAME,
        field: 'badge',
      })
    }
    const overwritten = preferRemote
      ? homeResult.conflicts.length +
        (archiveResult?.conflicts.length ?? 0) +
        (mergedMetadata.priorityBadgeConflict ? 1 : 0)
      : 0
    if (!preferRemote && (conflicts.length > 0 || !homeResult.merged)) {
      return { status: 'conflicts', conflicts }
    }
    // preferRemote でも解けない（リモート自身が構造不整合）。手元を残して中止する
    if (!homeResult.merged || (archiveResult && !archiveResult.merged)) {
      return { status: 'unavailable', reason: 'failed' }
    }

    const archiveMerged = archiveResult?.merged
    const changesLocal =
      !sameWorldContent(local.home, homeResult.merged) ||
      (!!local.archive && !!archiveMerged && !sameWorldContent(local.archive, archiveMerged)) ||
      priorityBadgeKey(metadata.value) !== priorityBadgeKey(mergedMetadata.metadata)

    return {
      status: 'mergeable',
      plan: {
        overwritten,
        changesLocal,
        baseSha,
        remoteSha,
        localFingerprint: local.fingerprint,
        home: { merged: homeResult.merged, remote: remote.home },
        archive:
          archiveResult?.merged && remote.archive
            ? { merged: archiveResult.merged, remote: remote.archive }
            : undefined,
        metadata: mergedMetadata.metadata,
      },
    }
  } catch (e) {
    console.error('analyzeConflictMerge failed:', e)
    return { status: 'unavailable', reason: 'failed' }
  }
}

/** 保存対象外（仮想ノート配下など）のローカル項目は、マージ結果の後ろにそのまま残す */
function withUnsaveable(merged: WorldSnapshot): { notes: Note[]; leaves: Leaf[] } {
  const unsaveableNotes = notes.value.filter((n) => !isNoteSaveable(n))
  const saveableNotes = notes.value.filter((n) => isNoteSaveable(n))
  const unsaveableLeaves = leaves.value.filter((l) => !isLeafSaveable(l, saveableNotes))
  return {
    notes: [...merged.notes, ...JSON.parse(JSON.stringify(unsaveableNotes))],
    leaves: [...merged.leaves, ...JSON.parse(JSON.stringify(unsaveableLeaves))],
  }
}

/**
 * IndexedDB を現在のメモリ上の内容で保存し直す（ベストエフォート。失敗はログのみ）。
 * - マージ結果を先に保存した後で反映を取りやめたとき、IndexedDB だけがマージ結果に
 *   なった不整合を残さない
 * - 反映したとき、保存を待つ間に割り込んだ反映前の内容の保存を、マージ結果で上書きする
 *
 * すべて保存できたら true
 */
async function persistFromMemory(): Promise<boolean> {
  const results = await Promise.allSettled([
    saveNotes(notes.value),
    saveLeaves(leaves.value),
    ...(isArchiveLoaded.value
      ? [saveArchiveNotes(archiveNotes.value), saveArchiveLeaves(archiveLeaves.value)]
      : []),
  ])
  for (const r of results) {
    if (r.status === 'rejected') console.error('Failed to restore persisted data:', r.reason)
  }
  return results.every((r) => r.status === 'fulfilled')
}

/**
 * 反映で書き始める前に立てた「欠けうる」の記録を、IndexedDB がメモリと同じ内容になったら解く。
 * 保存できなければ残る（次の起動では、マージも無人の自動 Push もせず、Pull し直す）
 */
async function settleCacheRecord(
  repoKey: RepoKey | null,
  persisted: Promise<boolean>
): Promise<void> {
  if (await persisted) setPersistedCacheBroken(repoKey, false)
}

/**
 * IME 変換中のエディタのうち、反映で本文が変わる（または消える）リーフがあるか。
 * 変換中の文字はまだストアに無く fingerprint では検出できない。そのまま反映すると、
 * 変換の確定で反映前の本文がマージ結果を上書きし、リモート側の変更が失われる。
 */
function isComposingOnMergedLeaf(plan: MergePlan, homeLeaves: Leaf[]): boolean {
  const composing = getComposingLeafIds()
  if (composing.length === 0) return false
  const current = [...leaves.value, ...archiveLeaves.value]
  const next = [...homeLeaves, ...(plan.archive?.merged.leaves ?? archiveLeaves.value)]
  return composing.some((id) => {
    const before = current.find((l) => l.id === id)
    return !!before && next.find((l) => l.id === id)?.content !== before.content
  })
}

/** リモート HEAD の確認（時間上限つき。超えたら通信を打ち切って null） */
async function fetchHeadWithTimeout(settings: Settings): Promise<string | null> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve(null)
    }, MERGE_HEAD_CHECK_TIMEOUT_MS)
  })
  try {
    const head = await Promise.race([fetchRemoteHeadSha(settings, controller.signal), timeout])
    return head && head.status === 'success' ? head.commitSha : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * マージ結果をローカルに反映する。
 *
 * 1. リモート HEAD が比較時の SHA のままか・ローカルが比較時の内容のままかを確かめる。
 *    変わっていれば何も書き換えずに `changed` を返す（resolveConflict が再比較）
 * 2. マージ結果を IndexedDB へ先に保存する。失敗したら SHA・ベースライン・ストアを
 *    進めずに `failed(save)` を返す（「SHA は新しいのに中身は古い」状態を作らない）。
 *    一部だけ保存できた場合や、保存の後でローカルが変わっていた場合は、IndexedDB が
 *    マージ結果のまま残るので、現在のメモリの内容をベストエフォートで保存し直してから返す
 * 3. メモリ上の状態（ストア・ベースライン・lastKnownCommitSha）を一度に書き換える
 *
 * 2 から保存し直しが済むまで、キャッシュの記録は「欠けうる」にする。保存の失敗や途中の終了で、
 * 中身と最後の同期コミットが食い違うキャッシュを、次の起動で正常扱いにしないため
 */
export async function applyConflictMerge(
  plan: MergePlan,
  settings: Settings
): Promise<ApplyMergeResult> {
  const headSha = await fetchHeadWithTimeout(settings)
  if (headSha === null) return { status: 'failed', reason: 'remote' }
  if (headSha !== plan.remoteSha) return { status: 'changed', side: 'remote' }
  const repoKey = getSyncTarget(settings).key
  const home = withUnsaveable(plan.home.merged)
  const localChanged = () =>
    readLocal().fingerprint !== plan.localFingerprint || isComposingOnMergedLeaf(plan, home.leaves)
  if (localChanged()) return { status: 'changed', side: 'local' }

  // ---- 先に IndexedDB へ保存する ----
  setPersistedCacheBroken(repoKey, true)
  const results = await Promise.allSettled([
    saveNotes(home.notes),
    saveLeaves(home.leaves),
    ...(plan.archive
      ? [saveArchiveNotes(plan.archive.merged.notes), saveArchiveLeaves(plan.archive.merged.leaves)]
      : []),
  ])
  const failed = results.find((r) => r.status === 'rejected')
  if (failed) {
    console.error('Failed to persist merged data:', (failed as PromiseRejectedResult).reason)
    await settleCacheRecord(repoKey, persistFromMemory())
    return { status: 'failed', reason: 'save' }
  }
  // 保存を待つ間にローカルが変わっていたら反映しない。IndexedDB はマージ結果を書いた後
  // なので、メモリ（＝実際の手元の内容）に戻しておく
  if (localChanged()) {
    await settleCacheRecord(repoKey, persistFromMemory())
    return { status: 'changed', side: 'local' }
  }

  const previousContent = new Map<string, string>()
  for (const leaf of [...leaves.value, ...archiveLeaves.value]) {
    previousContent.set(leaf.id, leaf.content)
  }

  // ---- メモリ上の状態を書き換える（ここから先は await しない） ----
  notes.value = home.notes
  leaves.value = home.leaves
  metadata.value = plan.metadata
  if (plan.archive) {
    archiveNotes.value = plan.archive.merged.notes
    archiveLeaves.value = plan.archive.merged.leaves
    archiveMetadata.value = plan.archive.remote.metadata
  }
  // ベースラインはリモート（＝新しい共通の基準）。ローカルの変更は差分として dirty に残る
  setLastPushedSnapshot(
    plan.home.remote.notes,
    plan.home.remote.leaves,
    plan.archive?.remote.notes,
    plan.archive?.remote.leaves
  )
  // #316: マージでリモートに揃えた SHA は Pull 由来として記録する（遅れ救済の対象にしない）
  markLastKnownFromPull(plan.remoteSha)
  lastKnownCommitSha.value = plan.remoteSha
  lastPulledPushCount.value = plan.home.remote.metadata.pushCount
  isStale.value = false
  refreshDirtyState()
  // 並べ替えだけの違いは dirty の差分に出ず、refreshDirtyState が isStructureDirty を下ろす。
  // 手元の並びをマージで残したのにリモートと違うなら、Push されるよう印を付け直す（#360 T13）
  if (
    worldOrderDiffers(plan.home.merged, plan.home.remote) ||
    (plan.archive && worldOrderDiffers(plan.archive.merged, plan.archive.remote))
  ) {
    isStructureDirty.value = true
  }
  // マージ結果の保存を待つ間に、背景化・離脱時の保存（#325）や自動保存が反映前のメモリを書いて
  // いることがある。そのままだと SHA だけ進んで中身が古くなり、次の比較でリモートの変更を
  // 手元の巻き戻しと扱うので、書き換えた後のメモリを最後に書く（ここから先の保存は新しい内容になる）
  // 保存はここで始める（以降の保存より先に並ぶ）。完了は、画面の更新を済ませてから待つ
  const persisted = persistFromMemory()
  appActions.rebuildLeafStats(home.leaves, home.notes)
  if (plan.archive) {
    archiveLeafStatsStore.rebuild(plan.archive.merged.leaves, plan.archive.merged.notes)
  }

  // 開いているペインの参照を新しいオブジェクトに差し替え、エディタの本文を追従させる
  const allNotes = [...home.notes, ...archiveNotes.value]
  const allLeaves = [...home.leaves, ...archiveLeaves.value]
  let paneTargetMissing = false
  const refreshNote = (note: Note | null): Note | null => {
    if (!note) return null
    const found = allNotes.find((n) => n.id === note.id)
    if (!found && isNoteSaveable(note)) paneTargetMissing = true
    return found ?? note
  }
  const refreshLeaf = (leaf: Leaf | null): Leaf | null => {
    if (!leaf) return null
    const found = allLeaves.find((l) => l.id === leaf.id)
    if (!found && !leaf.id.startsWith('__')) paneTargetMissing = true
    return found ?? leaf
  }
  const nextLeftNote = refreshNote(leftNote.value)
  const nextLeftLeaf = refreshLeaf(leftLeaf.value)
  const nextRightNote = refreshNote(rightNote.value)
  const nextRightLeaf = refreshLeaf(rightLeaf.value)
  if (paneTargetMissing) {
    // 開いていたノート/リーフがマージで消えた（リモートで削除された）: Pull と同じく URL から復元
    leftNote.value = null
    leftLeaf.value = null
    rightNote.value = null
    rightLeaf.value = null
    void appActions
      .restoreStateFromUrl()
      .catch((e) => console.error('restoreStateFromUrl failed:', e))
  } else {
    leftNote.value = nextLeftNote
    leftLeaf.value = nextLeftLeaf
    rightNote.value = nextRightNote
    rightLeaf.value = nextRightLeaf
  }
  for (const leaf of allLeaves) {
    const before = previousContent.get(leaf.id)
    if (before !== undefined && before !== leaf.content) {
      syncLeafEditors(leaf.id, leaf.content, undefined, { undoable: false })
    }
  }
  await settleCacheRecord(repoKey, persisted)
  return { status: 'applied' }
}
