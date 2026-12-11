/**
 * 期間限定の移行コード（#325）: 旧保存先のオフラインリーフを `agasteer/offline` へ移す。
 *
 * 【削除予定: 2027-03-01 以降】消してよい範囲は次のとおり。
 *   - このファイル全体
 *   - offline-migration.test.ts
 *   - stores/offline-leaf-loader.ts の import と呼び出し（コメントで示す 2 行）
 *   - i18n の toast.offlineLeafMigrationIncomplete
 * 削除後に初めて新版を開く端末では、旧保存先の内容は画面に出なくなる。
 *
 * 旧版はオフラインリーフをリポごとの DB（`agasteer/db/<owner>__<repo>` の `offline`
 * store）に持っていた。端末に残る全部を移す。内容が複数あれば全部つなげて残す。
 *
 * 失われず、二重にもならないための順序:
 *   1. 旧レコードを読む
 *   2. 移行先の 1 つの transaction で「内容の追記」と「追記済みの記録」を同時に書く
 *      （片方だけが残ることはない。再実行や別タブは記録を見て追記しない）
 *   3. 2 の complete を確認してから、旧レコードが読んだ時のままなら削除する
 *
 * 複数タブ: 移行は、他に新版のタブがないときだけ行う（Web Locks）。追記した場合は他の
 * タブへ通知するので、Web Locks がない環境でも開いているタブは読み直す。
 */

import { getSyncTarget } from '../sync/sync-target'
import type { Leaf } from '../types'
import { OFFLINE_LEAF_ID, getOfflineLeafInitialContent } from '../utils/offline'
import { OFFLINE_DB_STORE, openOfflineDb, notifyOfflineChanged } from './offline-storage'

const LEGACY_DB_PREFIX = 'agasteer/db/'
const LEGACY_STORE = 'offline'
/** 追記済みの旧レコードの記録。移行先の同じ store に別のキーで置く */
const LOG_KEY = '__legacy-migration__'
const LOCK_NAME = 'agasteer/offline-leaf'
const SEPARATOR = '\n\n---\n\n'
const OPEN_TIMEOUT_MS = 5000

interface LegacyRecord {
  dbName: string
  content: string
  badgeIcon: string
  badgeColor: string
  updatedAt: number
}

/** 追記済みの記録。本文のコピーは持たず、同じ内容かを見分けるキーだけを持つ */
interface LogEntry {
  dbName: string
  contentKey: string
  badgeIcon: string
  badgeColor: string
}

type KeyedRecord = LegacyRecord & { contentKey: string }

/** crypto.subtle がない環境（安全でないコンテキスト）では、本文そのものをキーにする */
async function contentKeyOf(content: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return `raw:${content}`
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(content))
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0'))
  return `sha256:${hex.join('')}`
}

function toRecord(dbName: string, leaf: Leaf): LegacyRecord {
  return {
    dbName,
    content: leaf.content ?? '',
    badgeIcon: leaf.badgeIcon ?? '',
    badgeColor: leaf.badgeColor ?? '',
    updatedAt: leaf.updatedAt ?? 0,
  }
}

function isSameRecord(a: LegacyRecord, b: LegacyRecord): boolean {
  return (
    a.dbName === b.dbName &&
    a.content === b.content &&
    a.badgeIcon === b.badgeIcon &&
    a.badgeColor === b.badgeColor
  )
}

/** 空や初期文言だけの内容は、利用者のメモではない */
function hasUserContent(content: string): boolean {
  const trimmed = content.trim()
  return trimmed !== '' && trimmed !== getOfflineLeafInitialContent().trim()
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'))
  })
}

/** localStorage に残るリポ名（現在・履歴・リポ単位の状態）。読むだけで、書き換えない */
function knownRepoNames(): string[] {
  try {
    const data = JSON.parse(localStorage.getItem('agasteer') ?? '{}')
    // 保存値は URL かもしれないので、旧 DB 名を作る前に保存キー（GitHub は `owner/repo`）に直す。
    // 認識できない値・既にキーのもの（byRepo の添え字）は生の値のまま（#378。設計書 §2.3）
    const toKey = (value: string): string => getSyncTarget({ repoName: value }).key ?? value
    return [
      data.settings?.repoName,
      ...(data.settings?.repoHistory ?? []),
      ...Object.keys(data.byRepo ?? {}),
    ]
      .filter((repo): repo is string => typeof repo === 'string' && repo !== '')
      .map(toKey)
  } catch (error) {
    console.warn('Failed to read known repository names:', error)
    return []
  }
}

/**
 * 旧 DB の候補名。列挙 API（indexedDB.databases()）がない環境では、localStorage に残る
 * リポ名（現在・履歴・リポ単位の状態）から作る。どれにも残っていないリポは見つからない。
 */
async function listLegacyDbNames(): Promise<string[]> {
  if (typeof indexedDB.databases === 'function') {
    try {
      const databases = await indexedDB.databases()
      return databases.map((d) => d.name ?? '').filter((name) => name.startsWith(LEGACY_DB_PREFIX))
    } catch (error) {
      console.warn('indexedDB.databases() failed; using known repository names:', error)
    }
  }
  return Array.from(
    new Set(knownRepoNames().map((repo) => LEGACY_DB_PREFIX + repo.replace(/\//g, '__')))
  )
}

/** 版を指定せず開く。存在しない DB は作らずに null を返す */
function openExistingDb(name: string): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    let settled = false
    let missing = false
    const timer = setTimeout(() => {
      settled = true
      reject(new Error(`Timed out opening ${name}`))
    }, OPEN_TIMEOUT_MS)
    const request = indexedDB.open(name)
    request.onupgradeneeded = () => {
      // 版なしの open で upgrade が走るのは、DB がなかった場合だけ。作成を取り消す
      missing = true
      request.transaction?.abort()
    }
    request.onsuccess = () => {
      clearTimeout(timer)
      const db = request.result
      if (settled) {
        db.close()
        return
      }
      db.onversionchange = () => db.close()
      resolve(db)
    }
    request.onerror = (event) => {
      clearTimeout(timer)
      if (missing) {
        event.preventDefault()
        resolve(null)
      } else {
        reject(request.error)
      }
    }
  })
}

async function readLegacy(dbName: string): Promise<LegacyRecord | null> {
  const db = await openExistingDb(dbName)
  if (!db) return null
  try {
    if (!db.objectStoreNames.contains(LEGACY_STORE)) return null
    const store = db.transaction(LEGACY_STORE, 'readonly').objectStore(LEGACY_STORE)
    const leaf = await requestResult<Leaf | undefined>(store.get(OFFLINE_LEAF_ID))
    return leaf ? toRecord(dbName, leaf) : null
  } finally {
    db.close()
  }
}

/** 読んだ時のままの旧レコードだけを消す（旧版のタブが書き換えていれば、次回また移す） */
async function removeLegacy(source: LegacyRecord): Promise<void> {
  const db = await openExistingDb(source.dbName)
  if (!db) return
  try {
    const tx = db.transaction(LEGACY_STORE, 'readwrite')
    const done = transactionDone(tx)
    const store = tx.objectStore(LEGACY_STORE)
    const request = store.get(OFFLINE_LEAF_ID)
    request.onsuccess = () => {
      const leaf = request.result as Leaf | undefined
      if (leaf && isSameRecord(toRecord(source.dbName, leaf), source)) {
        store.delete(OFFLINE_LEAF_ID)
      }
    }
    await done
  } finally {
    db.close()
  }
}

/** 移行先の内容と追記済みの記録から、書き込む内容を作る。移すものがなければ null */
function merge(saved: Leaf | undefined, log: LogEntry[], sources: KeyedRecord[]) {
  const isLogged = (source: KeyedRecord) =>
    log.some(
      (entry) =>
        entry.dbName === source.dbName &&
        entry.contentKey === source.contentKey &&
        entry.badgeIcon === source.badgeIcon &&
        entry.badgeColor === source.badgeColor
    )
  const fresh = sources.filter((s) => !isLogged(s)).sort((a, b) => b.updatedAt - a.updatedAt)
  if (fresh.length === 0) return null

  // 移行先の内容は先頭に残し、その後ろに新しい順で追記する。完全に同じ内容は重ねない
  const parts = saved && hasUserContent(saved.content) ? [saved.content] : []
  const known = new Set(log.map((entry) => entry.contentKey))
  for (const { content, contentKey } of fresh) {
    if (hasUserContent(content) && !parts.includes(content) && !known.has(contentKey)) {
      parts.push(content)
      known.add(contentKey)
    }
  }

  // バッジは 1 つしか持てない。移行先にあれば残し、なければ最も新しい旧バッジを採る
  const hasBadge = (b: { badgeIcon?: string; badgeColor?: string }) =>
    !!(b.badgeIcon || b.badgeColor)
  const badge = saved && hasBadge(saved) ? saved : (fresh.find(hasBadge) ?? saved)

  const leaf: Leaf & { rev: string } = {
    id: OFFLINE_LEAF_ID,
    title: 'Offline',
    noteId: '',
    order: -1,
    content: parts.join(SEPARATOR),
    badgeIcon: badge?.badgeIcon ?? '',
    badgeColor: badge?.badgeColor ?? '',
    updatedAt: Math.max(saved?.updatedAt ?? 0, ...fresh.map((s) => s.updatedAt)),
    rev: `migration:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  }
  // 利用者の内容もバッジもなければ、移行先のレコードは作らない・変えない
  const changesLeaf = parts.length > 0 || hasBadge(leaf)
  const added: LogEntry[] = fresh.map(({ dbName, contentKey, badgeIcon, badgeColor }) => ({
    dbName,
    contentKey,
    badgeIcon,
    badgeColor,
  }))
  return { leaf: changesLeaf ? leaf : null, log: [...log, ...added] }
}

async function mergeIntoDestination(sources: LegacyRecord[]): Promise<void> {
  // transaction の中では await できないので、キーは先に作る
  const keyed: KeyedRecord[] = await Promise.all(
    sources.map(async (s) => ({ ...s, contentKey: await contentKeyOf(s.content) }))
  )
  const db = await openOfflineDb()
  // 旧レコードを消す前提なので、ディスクへの書き出しまで待つ
  const tx = db.transaction(OFFLINE_DB_STORE, 'readwrite', { durability: 'strict' })
  const done = transactionDone(tx)
  const store = tx.objectStore(OFFLINE_DB_STORE)
  const savedRequest = store.get(OFFLINE_LEAF_ID)
  const logRequest = store.get(LOG_KEY)
  let changed = false
  logRequest.onsuccess = () => {
    try {
      const result = merge(savedRequest.result, logRequest.result?.entries ?? [], keyed)
      if (!result) return
      if (result.leaf) {
        store.put(result.leaf)
        changed = true
      }
      store.put({ id: LOG_KEY, entries: result.log })
    } catch (error) {
      console.error('Failed to merge legacy offline leaves:', error)
      tx.abort()
    }
  }
  await done
  if (changed) notifyOfflineChanged()
}

export interface MigrationResult {
  /** 読めずに移せなかった旧 DB がある */
  incomplete: boolean
}

async function migrate(): Promise<MigrationResult> {
  const sources: LegacyRecord[] = []
  let incomplete = false
  for (const name of await listLegacyDbNames()) {
    try {
      const record = await readLegacy(name)
      if (record) sources.push(record)
    } catch (error) {
      // 1 つ読めなくても他は移す。旧レコードは残り、次の起動で再び試みる
      console.error(`Failed to read the legacy offline leaf in ${name}:`, error)
      incomplete = true
    }
  }
  if (sources.length === 0) return { incomplete }

  // 失敗は呼び出し元へ投げる（移行が終わるまでオフラインリーフを利用可能にしない）
  await mergeIntoDestination(sources)

  for (const source of sources) {
    try {
      await removeLegacy(source)
    } catch (error) {
      // 追記済みの記録があるので、残っても二重にはならない
      console.warn(`Failed to remove the legacy offline leaf in ${source.dbName}:`, error)
    }
  }
  return { incomplete }
}

/** このタブがページを閉じるまで共有ロックを持ち、後から開くタブに移行させない */
function holdSharedLock(locks: LockManager): Promise<void> {
  return new Promise((acquired, failed) => {
    locks
      .request(LOCK_NAME, { mode: 'shared' }, () => {
        acquired()
        return new Promise<never>(() => {})
      })
      .catch(failed)
  })
}

let lockHeld = false

export async function migrateLegacyOfflineLeaves(): Promise<MigrationResult> {
  const locks = globalThis.navigator?.locks
  if (!locks) return migrate()
  let result: MigrationResult = { incomplete: false }
  if (lockHeld) return result
  await locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
    if (lock) result = await migrate()
  })
  // 別のタブが移行中なら、終わるまでここで待つ
  await holdSharedLock(locks)
  lockHeld = true
  return result
}
