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
  loadArchiveNotes,
  loadArchiveLeaves,
  setPersistedCacheIncomplete,
} from '../data'
import { isLocalIncomplete } from '../stores/local-completeness'
import { fetchRemoteHeadSha, fetchCommitSnapshot, type WorldData } from '../api'
import { calculateGitBlobSha } from '../api/github/sha'
import { isLeafSaveable, isNoteSaveable, PRIORITY_LEAF_ID, PRIORITY_LEAF_NAME } from '../utils'
import {
  mergeWorld,
  sameWorldContent,
  type MergeConflict,
  type WorldSnapshot,
} from '../sync/three-way-merge'
import { MERGE_COMPARE_TIMEOUT_MS, MERGE_HEAD_CHECK_TIMEOUT_MS } from '../sync/constants'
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
  /** 手元で消えた項目が未ロードのアーカイブのキャッシュにある（未 Push のアーカイブ移動） */
  | 'archiveNotLoaded'
  /** 共通の基準（最後に同期したコミット）が無い・取得できない */
  | 'baseUnavailable'
  /** リモート HEAD の内容を取得できない */
  | 'remoteUnavailable'
  /** 共通の基準に、metadata.json に ID の無いファイルがある */
  | 'untracked'
  /** metadata.json が壊れていて読めない */
  | 'metadataInvalid'
  /**
   * ロード済みのアーカイブが共通の基準と別の時点の内容（アーカイブはブランチの最新を
   * 読むため、最後に同期したコミットより新しいことがある）。そのまま比べると、
   * 他の端末が消したものを「ローカルにある」と誤認して復活させるおそれがある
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

/** 手元で消えていて、反映して Push するとリモートからも消える項目 */
export interface MergeDeletion {
  id: string
  world: 'home' | 'archive'
  kind: 'note' | 'leaf'
  /** 表示用のパス（リモートの名前） */
  path: string
}

export interface MergePlan {
  /** 空でなければ、利用者の確認なしに反映しない */
  deletions: MergeDeletion[]
  /** 反映で手元の内容が変わる（リモートから取り込むものがある） */
  changesLocal: boolean
  baseSha: string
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
 * リモートにあってマージ結果のどちらのワールドにも無い項目。home と archive の間の移動
 * （同じ ID が反対側にある）は削除ではない。
 */
function findDeletions(
  remote: { home: WorldSnapshot; archive?: WorldSnapshot },
  merged: { home: WorldSnapshot; archive?: WorldSnapshot }
): MergeDeletion[] {
  const kept = new Set(
    [merged.home, merged.archive].flatMap((w) =>
      w ? [...w.notes, ...w.leaves].map((x) => x.id) : []
    )
  )
  return (['home', 'archive'] as const).flatMap((world) => {
    const w = remote[world]
    if (!w) return []
    const noteMap = new Map(w.notes.map((n) => [n.id, n]))
    const notePath = (id: string | undefined): string => {
      const note = id ? noteMap.get(id) : undefined
      if (!note) return ''
      const parent = notePath(note.parentId)
      return parent ? `${parent}/${note.name}` : note.name
    }
    return [
      ...w.notes
        .filter((n) => !kept.has(n.id))
        .map((n) => ({ id: n.id, world, kind: 'note' as const, path: notePath(n.id) })),
      ...w.leaves
        .filter((l) => !kept.has(l.id))
        .map((l) => ({
          id: l.id,
          world,
          kind: 'leaf' as const,
          path: [notePath(l.noteId), l.title].filter(Boolean).join('/'),
        })),
    ]
  })
}

/**
 * 自動マージできるかの比較。
 */
export async function analyzeConflictMerge(
  staleResult: StaleCheckResult | undefined,
  settings: Settings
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
    return await Promise.race([analyze(staleResult, settings, controller.signal), timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function analyze(
  staleResult: StaleCheckResult | undefined,
  settings: Settings,
  signal: AbortSignal
): Promise<MergeAnalysis> {
  // 比べる2つのコミット。stale ならリモート HEAD と最後に同期したコミット、
  // up_to_date（起動時の未 Push 確認など、リモートは進んでいないがローカルに変更がある）なら
  // 両方とも最後に同期したコミット（＝ローカルの変更だけが取り込まれる）
  if (!staleResult || staleResult.status === 'check_failed') {
    return { status: 'unavailable', reason: 'remoteStateUnknown' }
  }
  const baseSha =
    staleResult.status === 'stale' ? staleResult.localCommitSha : lastKnownCommitSha.value
  if (!baseSha) return { status: 'unavailable', reason: 'baseUnavailable' }
  const remoteSha = staleResult.status === 'stale' ? staleResult.remoteCommitSha : baseSha

  try {
    // 欠けは削除として確認できるが、途中の Pull の内容には基準より新しい本文が混ざる。
    // それは「手元の編集」に見え、削除が無くてもリモートを黙って巻き戻すので、マージしない
    if (
      !appState.isFirstPriorityFetched ||
      appState.loadingLeafIds.size > 0 ||
      isLocalIncomplete()
    ) {
      return { status: 'unavailable', reason: 'localIncomplete' }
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
    const base = await fetchCommitSnapshot(settings, baseSha, {
      includeArchive,
      contentCache,
      signal,
    })
    if (base.status === 'error') {
      return { status: 'unavailable', reason: snapshotReason(base.reason, 'base') }
    }
    if (base.hasUntrackedEntries) return { status: 'unavailable', reason: 'untracked' }
    // ロード済みアーカイブの出どころが base コミットかを確かめる。アーカイブはブランチの
    // 最新を読み込むため、ロード時のベースラインが base のアーカイブと違うなら、
    // ローカルのアーカイブを base からの変更として比べられない（判定不能にする）
    if (
      includeArchive &&
      (!base.archive || !sameWorldContent(getArchiveBaseline(), base.archive))
    ) {
      return { status: 'unavailable', reason: 'archiveOutOfDate' }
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

    const homeResult = mergeWorld(base.home, local.home, remote.home)
    const archiveResult =
      local.archive && base.archive && remote.archive
        ? mergeWorld(base.archive, local.archive, remote.archive)
        : undefined

    const mergedMetadata = mergeMetadata(base.home.metadata, metadata.value, remote.home.metadata)
    const conflicts: WorldConflict[] = [
      ...homeResult.conflicts.map((c) => ({ ...c, world: 'home' as const })),
      ...(archiveResult?.conflicts ?? []).map((c) => ({ ...c, world: 'archive' as const })),
    ]
    if (mergedMetadata.priorityBadgeConflict) {
      conflicts.push({
        world: 'home',
        kind: 'attribute',
        target: 'leaf',
        path: PRIORITY_LEAF_NAME,
        field: 'badge',
      })
    }
    if (conflicts.length > 0 || !homeResult.merged) {
      return { status: 'conflicts', conflicts }
    }

    const archiveMerged = archiveResult?.merged
    const deletions = findDeletions(
      { home: remote.home, archive: archiveMerged ? remote.archive : undefined },
      { home: homeResult.merged, archive: archiveMerged ?? undefined }
    )
    // 未 Push のアーカイブ移動の後に再起動すると、アーカイブは未ロードに戻り、移動が削除に見える。
    // 反映して Push すると home から消えたままリモートのアーカイブに入らないので、確認も出さない
    if (!includeArchive && deletions.length > 0) {
      const cached = (await Promise.all([loadArchiveNotes(), loadArchiveLeaves()])).flat()
      const cachedIds = new Set(cached.map((x) => x.id))
      if (deletions.some((d) => cachedIds.has(d.id))) {
        return { status: 'unavailable', reason: 'archiveNotLoaded' }
      }
    }
    const changesLocal =
      !sameWorldContent(local.home, homeResult.merged) ||
      (!!local.archive && !!archiveMerged && !sameWorldContent(local.archive, archiveMerged)) ||
      priorityBadgeKey(metadata.value) !== priorityBadgeKey(mergedMetadata.metadata)

    return {
      status: 'mergeable',
      plan: {
        deletions,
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
async function settleCacheRecord(repoName: string, persisted: Promise<boolean>): Promise<void> {
  if (await persisted) setPersistedCacheIncomplete(repoName, false)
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
  const repoName = settings.repoName
  const home = withUnsaveable(plan.home.merged)
  const localChanged = () =>
    readLocal().fingerprint !== plan.localFingerprint || isComposingOnMergedLeaf(plan, home.leaves)
  if (localChanged()) return { status: 'changed', side: 'local' }

  // ---- 先に IndexedDB へ保存する ----
  setPersistedCacheIncomplete(repoName, true)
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
    await settleCacheRecord(repoName, persistFromMemory())
    return { status: 'failed', reason: 'save' }
  }
  // 保存を待つ間にローカルが変わっていたら反映しない。IndexedDB はマージ結果を書いた後
  // なので、メモリ（＝実際の手元の内容）に戻しておく
  if (localChanged()) {
    await settleCacheRecord(repoName, persistFromMemory())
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
  lastKnownCommitSha.value = plan.remoteSha
  lastPulledPushCount.value = plan.home.remote.metadata.pushCount
  isStale.value = false
  refreshDirtyState()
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
  await settleCacheRecord(repoName, persisted)
  return { status: 'applied' }
}
