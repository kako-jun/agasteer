/**
 * Pull / Push 競合時の3方向マージ（純粋層・#321）
 *
 * 共通の基準（base = 最後に同期したコミット）からの、ローカルとリモートそれぞれの変更を
 * 比較し、両方を安全に取り込めるかを判定する。fetch・ストア・DOM に一切触れない。
 *
 * - 行単位の diff3（`mergeLines`）: Myers 差分で base↔ローカル / base↔リモートの
 *   一致行を求め、両方で一致している行を境に変更箇所を区切る。片側だけが変えた箇所は
 *   その側を採り、両側が同じ内容に変えた箇所はそれを採る。両側が別の内容に変えた箇所
 *   （隣接行の編集を含む）は競合として返す。
 * - ノート / リーフ単位のマージ（`mergeWorld`）: ID で対応づけ、追加・削除・属性変更・
 *   本文を個別に判定する。片側削除＋他方編集、名前・場所・バッジの相反変更、マージ後の
 *   同名衝突、削除されたノートへの追加・移動は競合。並び順（order）の食い違いは
 *   競合にしない。リモートを取り込んだあとは手元の並びが優先される（#360 T13）:
 *   親（ノート / リーフの所属ノート）ごとに、手元が基準から相対順を変えていれば手元の順を
 *   採り、リモートで増えたものを末尾に足して 0 から振り直す。変えていなければリモートの順。
 */

import type { Leaf, Note } from '../types'
// 同名衝突は Push が実際に書き込むパス（サニタイズ・80文字切り込み）で判定する
import { buildPath, getFolderPath, sanitizePathPart } from '../api/github/paths'

// ============================================
// 行単位の差分（Myers）
// ============================================

/**
 * 差分の編集距離の上限。これを超える（大規模な書き換え）ときは、一致行の探索を
 * 打ち切って中間部分を「全体が変更された」と扱う。もう片側もそのリーフを編集して
 * いれば、離れた行でも競合になる（安全側。マージ不可で従来の選択肢に戻る）。
 */
const MAX_EDIT_DISTANCE = 2000

/**
 * a と b の一致行を求め、`matches[i] = j`（a[i] と b[j] が一致）/ `-1`（一致なし）で返す。
 * 共通の先頭・末尾を先に除いてから中間部分だけを Myers 差分にかける。
 */
export function matchLines(a: readonly string[], b: readonly string[]): Int32Array {
  const matches = new Int32Array(a.length).fill(-1)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) {
    matches[start] = start
    start++
  }
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
    matches[endA] = endB
  }
  if (endA > start && endB > start) {
    myersMatches(a, b, start, endA, start, endB, matches)
  }
  return matches
}

function myersMatches(
  a: readonly string[],
  b: readonly string[],
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
  out: Int32Array
): void {
  const n = aEnd - aStart
  const m = bEnd - bStart
  const max = Math.min(n + m, MAX_EDIT_DISTANCE)
  const offset = max + 1
  const v = new Int32Array(2 * max + 3)
  // trace[d] は d 回目の探索を始める直前の v の [-d-1, d+1] の範囲の写し
  const trace: Int32Array[] = []
  let found = false
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2))
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1]
      } else {
        x = v[offset + k - 1] + 1
      }
      let y = x - k
      while (x < n && y < m && a[aStart + x] === b[bStart + y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        found = true
        break
      }
    }
  }
  // 上限内で到達できなかった: 中間部分は一致なし（全体が変更）として扱う
  if (!found) return

  let x = n
  let y = m
  for (let d = trace.length - 1; d >= 0; d--) {
    const snap = trace[d]
    const at = (k: number) => snap[k + d + 1]
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && at(k - 1) < at(k + 1))) {
      prevK = k + 1
    } else {
      prevK = k - 1
    }
    const prevX = at(prevK)
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      out[aStart + x - 1] = bStart + y - 1
      x--
      y--
    }
    if (d > 0) {
      x = prevX
      y = prevY
    }
  }
}

// ============================================
// 行単位の3方向マージ（diff3）
// ============================================

/** 行単位の競合1件（行番号は 0 始まり、base の [baseStart, baseEnd)） */
export interface LineConflict {
  baseStart: number
  baseEnd: number
  base: string[]
  local: string[]
  remote: string[]
}

export interface LineMergeResult {
  /** 競合が無いときのマージ結果（競合があるときは null） */
  merged: string[] | null
  conflicts: LineConflict[]
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/**
 * 行配列の3方向マージ。
 */
export function mergeLines(
  base: readonly string[],
  local: readonly string[],
  remote: readonly string[]
): LineMergeResult {
  const toLocal = matchLines(base, local)
  const toRemote = matchLines(base, remote)
  const merged: string[] = []
  const conflicts: LineConflict[] = []

  let i = 0
  let j = 0
  let k = 0
  while (i < base.length || j < local.length || k < remote.length) {
    // 3者で一致している行（安定行）はそのまま出力
    if (i < base.length && toLocal[i] === j && toRemote[i] === k) {
      merged.push(base[i])
      i++
      j++
      k++
      continue
    }
    // 次の安定行（base 行が両側に一致している位置）を探し、そこまでを1つの変更箇所とする
    let ni = i
    while (ni < base.length && (toLocal[ni] < 0 || toRemote[ni] < 0)) ni++
    const nj = ni < base.length ? toLocal[ni] : local.length
    const nk = ni < base.length ? toRemote[ni] : remote.length
    const baseChunk = base.slice(i, ni)
    const localChunk = local.slice(j, nj)
    const remoteChunk = remote.slice(k, nk)
    if (sameLines(localChunk, baseChunk)) {
      merged.push(...remoteChunk)
    } else if (sameLines(remoteChunk, baseChunk) || sameLines(localChunk, remoteChunk)) {
      merged.push(...localChunk)
    } else {
      conflicts.push({
        baseStart: i,
        baseEnd: ni,
        base: baseChunk,
        local: localChunk,
        remote: remoteChunk,
      })
    }
    i = ni
    j = nj
    k = nk
  }

  return { merged: conflicts.length === 0 ? merged : null, conflicts }
}

/**
 * テキストの3方向マージ。改行（\n）で行に分け、結果は同じ区切りで連結する。
 */
export function mergeText(
  base: string,
  local: string,
  remote: string
): { merged: string | null; conflicts: LineConflict[] } {
  if (local === remote || remote === base) return { merged: local, conflicts: [] }
  if (local === base) return { merged: remote, conflicts: [] }
  const result = mergeLines(base.split('\n'), local.split('\n'), remote.split('\n'))
  return {
    merged: result.merged ? result.merged.join('\n') : null,
    conflicts: result.conflicts,
  }
}

// ============================================
// ノート / リーフ単位の3方向マージ
// ============================================

export interface WorldSnapshot {
  notes: Note[]
  leaves: Leaf[]
}

export type MergeConflictKind =
  /** 同じ行（隣接行を含む）を双方が別の内容に編集した */
  | 'content'
  /** 片側で削除し、もう片側で編集した */
  | 'deleteEdit'
  /** 名前・場所・バッジを双方が別の値に変更した */
  | 'attribute'
  /** マージすると同じ場所に同じ名前のノート/リーフが2つできる */
  | 'pathCollision'
  /** 削除されたノートへの追加・移動、または3階層以上になる移動 */
  | 'structure'

export type MergeConflictField = 'name' | 'location' | 'badge'

export interface MergeConflict {
  kind: MergeConflictKind
  target: 'note' | 'leaf'
  /** 表示用のパス（ノート名/サブノート名/リーフ名） */
  path: string
  /** kind='content' のときの行単位の競合 */
  lines?: LineConflict[]
  /** kind='deleteEdit' のとき、削除した側 */
  deletedBy?: 'local' | 'remote'
  /** kind='attribute' のとき、食い違った属性 */
  field?: MergeConflictField
  /** kind='attribute' のときの双方の値（表示用） */
  localValue?: string
  remoteValue?: string
}

export interface WorldMergeResult {
  /** 競合が無いときのマージ結果（競合があるときは null） */
  merged: WorldSnapshot | null
  conflicts: MergeConflict[]
}

function noteFolder(noteId: string | undefined, notes: readonly Note[]): string {
  const note = noteId ? notes.find((n) => n.id === noteId) : undefined
  if (!note) return ''
  const parent = note.parentId ? notes.find((n) => n.id === note.parentId) : undefined
  return parent ? `${parent.name}/${note.name}` : note.name
}

function joinPath(folder: string, name: string): string {
  return folder ? `${folder}/${name}` : name
}

function badgeOf(x: { badgeIcon?: string; badgeColor?: string }): string {
  return `${x.badgeIcon ?? ''}|${x.badgeColor ?? ''}`
}

/**
 * 名前の比較キー。base / リモートはコミットの tree（ファイル名・フォルダ名）から読むため、
 * Push 時のサニタイズ（`\/:*?"<>|#` → `-`、連続空白を1つ、80文字切り）を通った名前になる。
 * ローカルは元の名前のままなので、同じ正規化を通してから比べる（`11/25 memo` と
 * `11-25 memo` を「改名」と誤認しない）。ノート名も Pull 側で同じ関数を通る。
 */
const nameKey = (name: string) => sanitizePathPart(name)

function noteEdited(a: Note, b: Note): boolean {
  return (
    nameKey(a.name) !== nameKey(b.name) || a.parentId !== b.parentId || badgeOf(a) !== badgeOf(b)
  )
}

function leafEdited(a: Leaf, b: Leaf): boolean {
  return (
    nameKey(a.title) !== nameKey(b.title) ||
    a.noteId !== b.noteId ||
    a.content !== b.content ||
    badgeOf(a) !== badgeOf(b)
  )
}

/**
 * 名前用の pick3。比較は正規化したキーで行い、採る値は元の名前（ローカルの表記を優先）。
 */
function pickName(
  base: string,
  local: string,
  remote: string
): { value: string; conflict: boolean } {
  const b = nameKey(base)
  const l = nameKey(local)
  const r = nameKey(remote)
  if (l === r || r === b) return { value: local, conflict: false }
  if (l === b) return { value: remote, conflict: false }
  return { value: local, conflict: true }
}

/** 片側だけの変更を採る（両側が別の値に変えたら conflict=true） */
function pick3<T>(base: T, local: T, remote: T): { value: T; conflict: boolean } {
  if (local === remote || remote === base) return { value: local, conflict: false }
  if (local === base) return { value: remote, conflict: false }
  return { value: local, conflict: true }
}

/**
 * 1つのワールド（home / archive）のノート・リーフを3方向マージする。
 */
export function mergeWorld(
  base: WorldSnapshot,
  local: WorldSnapshot,
  remote: WorldSnapshot
): WorldMergeResult {
  const { merged, conflicts } = mergeWorldCore(base, local, remote)
  return { merged, conflicts: conflicts.map(({ ids: _ids, ...c }) => c) }
}

/** 衝突に、関わった項目の ID（#360 T27）を足したもの。同名衝突・構造は関わった全項目を含む */
interface MergeConflictWithIds extends MergeConflict {
  ids: string[]
}

function mergeWorldCore(
  base: WorldSnapshot,
  local: WorldSnapshot,
  remote: WorldSnapshot,
  /**
   * #360 T27: この ID の項目は 3 方向の判定をせず、リモートの状態（あればリモートの版、
   * 無ければ無し）にする。「Pull で上書き」が、衝突した項目だけをリモートに揃えるために使う
   */
  remoteIds?: ReadonlySet<string>
): { merged: WorldSnapshot | null; conflicts: MergeConflictWithIds[] } {
  const conflicts: MergeConflictWithIds[] = []
  const notePath = (note: Note, notes: readonly Note[]) =>
    joinPath(noteFolder(note.parentId, notes), note.name)
  const leafPath = (leaf: Leaf, notes: readonly Note[]) =>
    joinPath(noteFolder(leaf.noteId, notes), leaf.title)

  // ---- ノート ----
  const baseNotes = new Map(base.notes.map((n) => [n.id, n]))
  const localNotes = new Map(local.notes.map((n) => [n.id, n]))
  const remoteNotes = new Map(remote.notes.map((n) => [n.id, n]))
  const noteIds = orderedIds(local.notes, remote.notes, base.notes)
  const mergedNotes: Note[] = []

  for (const id of noteIds) {
    const b = baseNotes.get(id)
    const l = localNotes.get(id)
    const r = remoteNotes.get(id)
    if (remoteIds?.has(id)) {
      if (r) mergedNotes.push(r)
      continue
    }
    if (l && r) {
      const ref = b ?? r
      const name = pickName(ref.name, l.name, r.name)
      const parentId = pick3(ref.parentId, l.parentId, r.parentId)
      const badge = pick3(badgeOf(ref), badgeOf(l), badgeOf(r))
      const order = pick3(ref.order, l.order, r.order)
      const path = notePath(l, local.notes)
      if (name.conflict) {
        conflicts.push({
          kind: 'attribute',
          target: 'note',
          ids: [id],
          path,
          field: 'name',
          localValue: l.name,
          remoteValue: r.name,
        })
      }
      if (parentId.conflict) {
        conflicts.push({
          kind: 'attribute',
          target: 'note',
          ids: [id],
          path,
          field: 'location',
          localValue: noteFolder(l.parentId, local.notes),
          remoteValue: noteFolder(r.parentId, remote.notes),
        })
      }
      if (badge.conflict) {
        conflicts.push({ kind: 'attribute', target: 'note', ids: [id], path, field: 'badge' })
      }
      const badgeSource = badge.value === badgeOf(l) ? l : r
      mergedNotes.push({
        id,
        name: name.value,
        parentId: parentId.value,
        // 並び順の相反の既定はリモート側。手元が並べ替えた親は下の reconcileOrder が手元優先に直す
        order: order.conflict ? r.order : order.value,
        badgeIcon: badgeSource.badgeIcon,
        badgeColor: badgeSource.badgeColor,
      })
    } else if (l && !r) {
      if (!b) {
        mergedNotes.push(l) // ローカルで追加
      } else if (noteEdited(b, l)) {
        conflicts.push({
          kind: 'deleteEdit',
          target: 'note',
          ids: [id],
          path: notePath(l, local.notes),
          deletedBy: 'remote',
        })
      }
      // それ以外: リモートで削除（ローカルは未変更）→ 削除を採る
    } else if (!l && r) {
      if (!b) {
        mergedNotes.push(r) // リモートで追加
      } else if (noteEdited(b, r)) {
        conflicts.push({
          kind: 'deleteEdit',
          target: 'note',
          ids: [id],
          path: notePath(r, remote.notes),
          deletedBy: 'local',
        })
      }
    }
    // 双方で削除: 何もしない
  }

  // ---- リーフ ----
  const baseLeaves = new Map(base.leaves.map((x) => [x.id, x]))
  const localLeaves = new Map(local.leaves.map((x) => [x.id, x]))
  const remoteLeaves = new Map(remote.leaves.map((x) => [x.id, x]))
  const leafIds = orderedIds(local.leaves, remote.leaves, base.leaves)
  const mergedLeaves: Leaf[] = []

  for (const id of leafIds) {
    const b = baseLeaves.get(id)
    const l = localLeaves.get(id)
    const r = remoteLeaves.get(id)
    if (remoteIds?.has(id)) {
      if (r) mergedLeaves.push(r)
      continue
    }
    if (l && r) {
      const path = leafPath(l, local.notes)
      // base に無い同一 ID（通常は起こらない）: 空の base として扱う
      const ref: Leaf = b ?? { ...r, title: '', content: '', noteId: '' }
      const title = pickName(ref.title, l.title, r.title)
      const noteId = pick3(ref.noteId, l.noteId, r.noteId)
      const badge = pick3(badgeOf(ref), badgeOf(l), badgeOf(r))
      const order = pick3(ref.order, l.order, r.order)
      const text = mergeText(ref.content, l.content, r.content)
      if (title.conflict) {
        conflicts.push({
          kind: 'attribute',
          target: 'leaf',
          ids: [id],
          path,
          field: 'name',
          localValue: l.title,
          remoteValue: r.title,
        })
      }
      if (noteId.conflict) {
        conflicts.push({
          kind: 'attribute',
          target: 'leaf',
          ids: [id],
          path,
          field: 'location',
          localValue: noteFolder(l.noteId, local.notes),
          remoteValue: noteFolder(r.noteId, remote.notes),
        })
      }
      if (badge.conflict) {
        conflicts.push({ kind: 'attribute', target: 'leaf', ids: [id], path, field: 'badge' })
      }
      if (text.merged === null) {
        conflicts.push({
          kind: 'content',
          target: 'leaf',
          ids: [id],
          path,
          lines: text.conflicts,
        })
      }
      const badgeSource = badge.value === badgeOf(l) ? l : r
      const content = text.merged ?? l.content
      mergedLeaves.push({
        id,
        title: title.value,
        noteId: noteId.value,
        content,
        updatedAt: Math.max(l.updatedAt, r.updatedAt),
        order: order.conflict ? r.order : order.value,
        badgeIcon: badgeSource.badgeIcon,
        badgeColor: badgeSource.badgeColor,
        // blobSha はリモートの本文と一致するときだけ引き継ぐ（Pull の blob キャッシュ用）
        blobSha: content === r.content ? r.blobSha : undefined,
      })
    } else if (l && !r) {
      if (!b) {
        mergedLeaves.push(l)
      } else if (leafEdited(b, l)) {
        conflicts.push({
          kind: 'deleteEdit',
          target: 'leaf',
          ids: [id],
          path: leafPath(l, local.notes),
          deletedBy: 'remote',
        })
      }
    } else if (!l && r) {
      if (!b) {
        mergedLeaves.push(r)
      } else if (leafEdited(b, r)) {
        conflicts.push({
          kind: 'deleteEdit',
          target: 'leaf',
          ids: [id],
          path: leafPath(r, remote.notes),
          deletedBy: 'local',
        })
      }
    }
  }

  // ---- マージ後の構造の検査 ----
  const mergedNoteMap = new Map(mergedNotes.map((n) => [n.id, n]))
  for (const note of mergedNotes) {
    if (!note.parentId) continue
    const parent = mergedNoteMap.get(note.parentId)
    if (!parent || parent.parentId) {
      conflicts.push({
        kind: 'structure',
        target: 'note',
        ids: [note.id, note.parentId],
        path: notePath(note, mergedNotes),
      })
    }
  }
  for (const leaf of mergedLeaves) {
    if (!mergedNoteMap.has(leaf.noteId)) {
      const notes = localLeaves.has(leaf.id) ? local.notes : remote.notes
      conflicts.push({
        kind: 'structure',
        target: 'leaf',
        ids: [leaf.id, leaf.noteId],
        path: leafPath(leaf, notes),
      })
    }
  }
  // 同名衝突（Push 時のファイルパスが重なると片方が黙って失われる）。
  // 表示名ではなく、Push と同じ getFolderPath / buildPath で作った実パスで比べる
  // （buildPath はリーフ名の `\/:*?"<>|#` を `-` に、連続空白を1つにし、80文字で切る）。
  const seenNotePaths = new Map<string, string>()
  for (const note of mergedNotes) {
    const key = getFolderPath(note, mergedNotes)
    const first = seenNotePaths.get(key)
    if (first !== undefined) {
      conflicts.push({
        kind: 'pathCollision',
        target: 'note',
        ids: [note.id, first],
        path: notePath(note, mergedNotes),
      })
    } else {
      seenNotePaths.set(key, note.id)
    }
  }
  const seenLeafPaths = new Map<string, string>()
  for (const leaf of mergedLeaves) {
    // ノートが無いリーフは上の structure で競合済み（buildPath の警告も避ける）
    if (!mergedNoteMap.has(leaf.noteId)) continue
    const key = buildPath(leaf, mergedNotes)
    const first = seenLeafPaths.get(key)
    if (first !== undefined) {
      conflicts.push({
        kind: 'pathCollision',
        target: 'leaf',
        ids: [leaf.id, first],
        path: leafPath(leaf, mergedNotes),
      })
    } else {
      seenLeafPaths.set(key, leaf.id)
    }
  }

  if (conflicts.length === 0) {
    // mergedNotes / mergedLeaves には local / remote の要素が参照のまま入っている。
    // order を書き換える前に複製し、呼び出し元の base / local / remote（plan.home.remote 等）を壊さない
    for (let i = 0; i < mergedNotes.length; i++) mergedNotes[i] = { ...mergedNotes[i] }
    for (let i = 0; i < mergedLeaves.length; i++) mergedLeaves[i] = { ...mergedLeaves[i] }
    reconcileOrder(mergedNotes, base.notes, local.notes, remote.notes, (n) => n.parentId ?? '')
    reconcileOrder(mergedLeaves, base.leaves, local.leaves, remote.leaves, (l) => l.noteId)
  }

  return {
    merged:
      conflicts.length === 0
        ? {
            notes: mergedNotes.sort((a, b) => a.order - b.order),
            leaves: mergedLeaves.sort((a, b) => a.order - b.order),
          }
        : null,
    conflicts,
  }
}

/**
 * 「Pull で上書き」用の3方向マージ（#360 T27）。通常のマージで衝突した項目だけをリモートの
 * 状態にし、衝突していない手元の変更（編集・追加・削除・並び順）は残す。
 *
 * - 本文が衝突したリーフは、行単位でなくリーフ単位でリモートの版にする（ダイアログが衝突を
 *   リーフごとに見せているので、選んだときに見えていた範囲と一致する）
 * - 項目をリモートの状態にすると、別の同名衝突などが新しく出ることがある。出なくなるまで、
 *   関わった項目（同名衝突の相手・親ノートなど）を足して繰り返す。関わった項目も置き換わるので、
 *   衝突した項目に連動する項目（例: 削除されたノートに手元で足したリーフ）は残らない
 * - 進まなくなったら、base と local にある全項目の ID をリモートの状態にする（フォールバック。
 *   リモートにだけある項目は元から取り込まれているので、結果はリモートそのものになる）
 * - リモート自身が構造不整合（3階層以上・存在しないノートを指すリーフなど）のときは、全項目を
 *   リモートの状態にしても衝突が残り、解けない。その場合は `merged: null` を返す（呼び出し側は
 *   手元を残して中止する）。反復は項目数で上限を設けるので、必ず終わる
 * - `conflicts` は最初に見つかった衝突（ダイアログが見せた範囲）。件数の表示に使う。連動して
 *   置き換わった項目は数えない
 */
export function mergeWorldPreferRemote(
  base: WorldSnapshot,
  local: WorldSnapshot,
  remote: WorldSnapshot
): { merged: WorldSnapshot | null; conflicts: MergeConflict[] } {
  const remoteIds = new Set<string>()
  const allIds = new Set(
    [...base.notes, ...base.leaves, ...local.notes, ...local.leaves].map((x) => x.id)
  )
  let first: MergeConflict[] | undefined
  let fellBack = false
  // 1回ごとに remoteIds が増えるか、フォールバックに入る。項目数 + 余裕で必ず抜ける。
  // allIds は base と local の ID だけで、リモートにだけある ID は数えない。リモートが不整合のとき、
  // リモートだけの ID が1つずつ足されて上限に達しうるが、その結果は安全側の merged: null になる
  for (let i = 0; i <= allIds.size + 2; i++) {
    const result = mergeWorldCore(base, local, remote, remoteIds)
    first ??= result.conflicts.map(({ ids: _ids, ...c }) => c)
    if (result.merged) return { merged: result.merged, conflicts: first }
    if (fellBack) break
    const before = remoteIds.size
    for (const c of result.conflicts) for (const id of c.ids) remoteIds.add(id)
    if (remoteIds.size === before) {
      for (const id of allIds) remoteIds.add(id)
      fellBack = true
    }
  }
  return { merged: null, conflicts: first ?? [] }
}

/**
 * 親ごとの並び順を決め直す（#360 T13）。merged の order を書き換える。
 *
 * 親（parentOf の値）ごとに、基準と手元の両方でその親にある項目（マージ後も同じ親）の
 * 相対順を比べる。値ではなく並びで比べるのは、削除の詰め直しを並べ替えと見なさないため。
 * - 手元が並べ替えていない: 何もしない（項目ごとの選び方＝片側だけの変更はその側、のまま）
 * - 手元が並べ替えた: 手元でその親にある項目を手元の順に、残り（リモートで増えた・移された）を
 *   リモートの順で末尾に並べ、0 から振り直す（重複・欠番が出ない）
 */
function reconcileOrder<T extends { id: string; order: number }>(
  merged: T[],
  base: readonly T[],
  local: readonly T[],
  remote: readonly T[],
  parentOf: (x: T) => string
): void {
  const baseMap = new Map(base.map((x) => [x.id, x]))
  const localMap = new Map(local.map((x) => [x.id, x]))
  const remoteMap = new Map(remote.map((x) => [x.id, x]))
  const groups = new Map<string, T[]>()
  for (const x of merged) {
    const key = parentOf(x)
    const g = groups.get(key)
    if (g) g.push(x)
    else groups.set(key, [x])
  }
  // order 昇順（同値は配列の順）に並べた ID 列
  // 並べ替えたかの判定では同順位を ID で決める（配列の並びは保存の都合で変わりうる）。
  // 結果を作るとき（byIndex）は、元から重複していた項目の表示順（配列順）を保つため配列の順にする
  const sequence = (xs: readonly T[], ids: ReadonlySet<string>, byIndex = false) =>
    xs
      .map((x, i) => ({ x, i }))
      .filter(({ x }) => ids.has(x.id))
      .sort(
        (a, b) =>
          a.x.order - b.x.order ||
          (byIndex ? a.i - b.i : a.x.id < b.x.id ? -1 : a.x.id > b.x.id ? 1 : 0)
      )
      .map(({ x }) => x.id)
  for (const [key, group] of groups) {
    const common = new Set(
      group
        .filter((x) => {
          const b = baseMap.get(x.id)
          const l = localMap.get(x.id)
          return b && l && parentOf(b) === key && parentOf(l) === key
        })
        .map((x) => x.id)
    )
    const baseSeq = sequence(base, common)
    const localSeq = sequence(local, common)
    if (baseSeq.length === localSeq.length && baseSeq.every((id, i) => id === localSeq[i])) {
      // 手元は並べ替えていない。ただし手元で追加した・別の親から移してきた項目があると、リモートの項目と
      // order が重なりうる（追加・移動は末尾の値で、リモートの追加と同じ値になる）。
      // 重なったときだけ、いまの並び（同値は手元の項目が先）のまま 0 から振り直す
      const movedIn = group.some((x) => {
        const b = baseMap.get(x.id)
        const l = localMap.get(x.id)
        // 手元で追加した項目、または別の親から移してきた項目
        return l && parentOf(l) === key && (!b || parentOf(b) !== key)
      })
      if (movedIn && new Set(group.map((x) => x.order)).size !== group.length) {
        group
          .map((x, i) => ({ x, i }))
          .sort((a, b) => a.x.order - b.x.order || a.i - b.i)
          .forEach(({ x }, i) => {
            x.order = i
          })
      }
      continue
    }

    const byId = new Map(group.map((x) => [x.id, x]))
    const inLocal = new Set(
      group
        .filter((x) => {
          const l = localMap.get(x.id)
          return l && parentOf(l) === key
        })
        .map((x) => x.id)
    )
    const rest = new Set(group.filter((x) => !inLocal.has(x.id)).map((x) => x.id))
    const restSeq = group
      .map((x, i) => ({ x, i, r: remoteMap.get(x.id) }))
      .filter(({ x }) => rest.has(x.id))
      .sort((a, b) => (a.r?.order ?? a.x.order) - (b.r?.order ?? b.x.order) || a.i - b.i)
      .map(({ x }) => x.id)
    const finalIds = [...sequence(local, inLocal, true), ...restSeq]
    finalIds.forEach((id, i) => {
      byId.get(id)!.order = i
    })
  }
}

/**
 * マージ結果の並びがリモートと違うか（#360 T13）。親ごとに、双方にある項目の並びを比べる。
 * 手元の並べ替えをマージで残したとき、Push が必要（dirty）かの判定に使う。
 * 同順位は ID で決める。項目の親が違う（手元の移動がマージ結果に残っている）場合も、
 * 親ごとの並びが変わるので true になる（移動自体も Push が要るため問題ない）。
 */
export function worldOrderDiffers(merged: WorldSnapshot, remote: WorldSnapshot): boolean {
  const differs = <T extends { id: string; order: number }>(
    m: readonly T[],
    r: readonly T[],
    parentOf: (x: T) => string
  ) => {
    const remoteIds = new Set(r.map((x) => x.id))
    const mergedIds = new Set(m.map((x) => x.id))
    const seq = (xs: readonly T[], other: ReadonlySet<string>) => {
      const groups = new Map<string, string[]>()
      xs.map((x, i) => ({ x, i }))
        .filter(({ x }) => other.has(x.id))
        .sort((a, b) => a.x.order - b.x.order || (a.x.id < b.x.id ? -1 : a.x.id > b.x.id ? 1 : 0))
        .forEach(({ x }) => {
          const k = parentOf(x)
          const g = groups.get(k)
          if (g) g.push(x.id)
          else groups.set(k, [x.id])
        })
      return groups
    }
    const a = seq(m, remoteIds)
    const b = seq(r, mergedIds)
    for (const [k, ids] of a) {
      const o = b.get(k) ?? []
      if (ids.length !== o.length || ids.some((id, i) => id !== o[i])) return true
    }
    return false
  }
  return (
    differs(merged.notes, remote.notes, (n) => n.parentId ?? '') ||
    differs(merged.leaves, remote.leaves, (l) => l.noteId)
  )
}

/** ローカル → リモート → base の出現順で ID を重複なく並べる */
function orderedIds(...lists: ReadonlyArray<readonly { id: string }[]>): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const list of lists) {
    for (const x of list) {
      if (!seen.has(x.id)) {
        seen.add(x.id)
        ids.push(x.id)
      }
    }
  }
  return ids
}

/**
 * 2つのワールドの内容が同じか（ID ごとに名前・親・バッジ・並び順・本文を比べる。
 * updatedAt / blobSha は比べない）。#321: ロード済みアーカイブが base コミットから
 * 読まれたものかの確認に使う。
 *
 * - 名前は Push の正規化（`nameKey`）を通して比べる（tree から読んだ側はサニタイズ済み）
 * - parentId の undefined と null、バッジの undefined と '' は同じものとして扱う。
 *   metadata.json は undefined のバッジを書かず、読み戻すと undefined / 欠落になるため、
 *   「値が無い」の表し方の違いを内容の違いと誤認しない
 */
export function sameWorldContent(a: WorldSnapshot, b: WorldSnapshot): boolean {
  const noteKey = (n: Note) =>
    JSON.stringify([n.id, nameKey(n.name), n.parentId ?? null, badgeOf(n), n.order])
  const leafKey = (l: Leaf) =>
    JSON.stringify([l.id, nameKey(l.title), l.noteId, l.content, badgeOf(l), l.order])
  const keys = <T>(xs: readonly T[], f: (x: T) => string) => xs.map(f).sort().join('\n')
  return (
    keys(a.notes, noteKey) === keys(b.notes, noteKey) &&
    keys(a.leaves, leafKey) === keys(b.leaves, leafKey)
  )
}
