/**
 * オフラインリーフの IndexedDB 読み書き（#325）
 *
 * オフラインリーフは GitHub と無関係なメモなので、リポに依存しない専用 DB
 * （`agasteer/offline`）に端末で 1 つだけ持つ（ADR-0004）。
 * GitHub から復元できないため、変更のたびに保存する（デバウンスしない）。
 *
 * 書き込み順の保証: 書き込む内容は呼び出し時点の引数ではなく「put する時点で最後に
 * 渡された内容」。DB を開くのを待った古い呼び出しが後から transaction を作っても、
 * 新しい内容を古い内容で上書きしない。readwrite transaction は作成順に実行される。
 *
 * 複数タブ: 書き込みの完了後に他のタブへ通知する。レコードには版（rev）を持たせ、
 * 他のタブの内容を画面に反映し終えるまで（incoming）は、このタブの内容と合わせて保存する。
 */

import type { Leaf } from '../types'
import { OFFLINE_LEAF_ID } from '../utils/offline'
import { reconcileOfflineLeaf, isSameOfflineLeaf } from '../utils/offline-reconcile'

const DB_NAME = 'agasteer/offline'
const DB_VERSION = 1
export const OFFLINE_DB_STORE = 'offline'
const CHANNEL_NAME = 'agasteer/offline'
const OPEN_TIMEOUT_MS = 5000

export type StoredOfflineLeaf = Leaf & { rev?: string }

export interface OfflineStorageListener {
  /** 他のタブ（または移行）が保存した */
  externalChange: () => void
  /** 書き直しの際に、他のタブの内容が保存されていると分かった */
  incomingHeld: () => void
  /** 保存に失敗した（成功するまで 1 回だけ） */
  saveFailed: () => void
}

let openDb: IDBDatabase | null = null
let openingDb: Promise<IDBDatabase> | null = null
/** 書き込み完了をまだ確認できていない最新内容（失敗した場合も残る） */
let unsaved: Leaf | null = null
let failed = false
/** このタブの画面の内容が元にしているレコード。null はレコードなし */
let base: StoredOfflineLeaf | null = null
/** 他のタブが保存し、画面にまだ反映していないレコード */
let incoming: StoredOfflineLeaf | null = null
let wroteWhileHolding = false
const tabId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
let sequence = 0
let baseSequence = 0
let listener: OfflineStorageListener | null = null
let channel: BroadcastChannel | null = null

function getChannel(): BroadcastChannel | null {
  if (!channel && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(CHANNEL_NAME)
    channel.onmessage = () => listener?.externalChange()
    // Node（テスト）でプロセスの終了を妨げない。ブラウザにはないメソッド
    ;(channel as { unref?: () => void }).unref?.()
  }
  return channel
}

export function setOfflineStorageListener(next: OfflineStorageListener): void {
  listener = next
  getChannel()
}

export function notifyOfflineChanged(): void {
  getChannel()?.postMessage('changed')
}

export function openOfflineDb(): Promise<IDBDatabase> {
  if (openDb) return Promise.resolve(openDb)
  if (openingDb) return openingDb
  const promise = new Promise<IDBDatabase>((resolve, reject) => {
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      reject(new Error('Offline DB open timed out'))
    }, OPEN_TIMEOUT_MS)
    const fail = (error: unknown) => {
      clearTimeout(timer)
      reject(error)
    }
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION)
    } catch (error) {
      fail(error)
      return
    }
    request.onupgradeneeded = () => {
      request.result.createObjectStore(OFFLINE_DB_STORE, { keyPath: 'id' })
    }
    request.onerror = () => fail(request.error)
    request.onsuccess = () => {
      clearTimeout(timer)
      const db = request.result
      if (timedOut) {
        db.close()
        return
      }
      const forget = () => {
        if (openDb === db) openDb = null
      }
      db.onversionchange = () => {
        db.close()
        forget()
      }
      db.onclose = forget
      openDb = db
      resolve(db)
    }
  })
  openingDb = promise
  const settled = () => {
    if (openingDb === promise) openingDb = null
  }
  promise.then(settled, settled)
  return promise
}

function isOwnOrKnown(record: StoredOfflineLeaf): boolean {
  return !!record.rev && (record.rev.startsWith(`${tabId}:`) || record.rev === base?.rev)
}

function putLatest(db: IDBDatabase): Promise<void> {
  if (!unsaved) return Promise.resolve()
  // 接続が閉じかけている場合はここで同期的に例外になる
  const tx = db.transaction(OFFLINE_DB_STORE, 'readwrite')
  const store = tx.objectStore(OFFLINE_DB_STORE)
  let written: { source: Leaf; record: StoredOfflineLeaf; sequence: number } | null = null
  let combined = false
  let conflictFound = false
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => {
      if (written) {
        if (unsaved === written.source) unsaved = null
        failed = false
        if (!combined && written.sequence > baseSequence) {
          base = written.record
          baseSequence = written.sequence
        }
        notifyOfflineChanged()
      }
      resolve()
      if (conflictFound || combined) listener?.incomingHeld()
    }
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'))
  })
  const put = () => {
    const source = unsaved
    if (!source) return
    const content = incoming ? reconcileOfflineLeaf(base, source, incoming) : source
    combined = incoming !== null
    if (combined) wroteWhileHolding = true
    const mySequence = ++sequence
    const record = { ...content, rev: `${tabId}:${mySequence}` }
    store.put(record)
    written = { source, record, sequence: mySequence }
    // 背景化の直後でも早くコミットされるよう、明示的に確定する（未対応環境では自動コミット）
    tx.commit?.()
  }
  if (!failed) {
    // 通常の書き込みは await もコールバックも挟まない（離脱の直前でも発行できるように）
    put()
    return done
  }
  // 失敗した内容の書き直し: その間に他のタブが保存していれば、上書きせず合わせる
  const read = store.get(OFFLINE_LEAF_ID)
  read.onsuccess = () => {
    const current = read.result as StoredOfflineLeaf | undefined
    // 保持している内容より後に保存されていれば、新しい方と合わせる
    if (current && !isOwnOrKnown(current) && current.rev !== incoming?.rev) {
      incoming = current
      conflictFound = true
    }
    try {
      put()
    } catch (error) {
      console.error('Failed to rewrite offline leaf:', error)
      tx.abort()
    }
  }
  return done
}

async function writeLatest(): Promise<void> {
  // 開いている接続があれば、await を挟まずに transaction を作る
  if (openDb) {
    try {
      return await putLatest(openDb)
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'InvalidStateError') throw error
      openDb = null
    }
  }
  await putLatest(await openOfflineDb())
}

function handleWriteError(error: unknown): void {
  console.error('Failed to persist offline leaf:', error)
  if (failed) return
  failed = true
  listener?.saveFailed()
}

/** オフラインリーフを保存する。leaf は呼び出し後に変更しないこと。例外は投げない */
export function writeOfflineLeaf(leaf: Leaf): Promise<void> {
  unsaved = leaf
  return writeLatest().catch(handleWriteError)
}

/** 失敗した内容が残っていれば書き直す */
export function flushOfflineWrites(): Promise<void> {
  return failed && unsaved ? writeLatest().catch(handleWriteError) : Promise.resolve()
}

/** 画面に読み込んだレコードを、このタブの内容の元にする */
export function adoptOfflineRecord(record: StoredOfflineLeaf | null): void {
  base = record
  baseSequence = ++sequence
}

/**
 * 他のタブが保存したレコードを、画面へ反映するまで保持する。
 * 自分の書き込みや、反映済みのレコードなら何もしない。
 */
export function holdIncomingOfflineLeaf(record: StoredOfflineLeaf): boolean {
  if (isOwnOrKnown(record)) return false
  incoming = record
  // 失敗した内容が残っていれば、保持した内容と合わせて書き直す
  void flushOfflineWrites()
  return true
}

export function hasIncomingOfflineLeaf(): boolean {
  return incoming !== null
}

/**
 * 保持している内容を画面の内容 mine に反映する。戻り値を画面に表示すること。
 * combined は、両方が変わっていたので両方の内容をつなげたことを表す。
 *
 * 保存に失敗している間は反映しない（null）。画面は自分の内容のままにして、保存には両方を
 * 含め、書き込みが成功した時に反映する。失敗中に反映すると、相手が保存するたびに、
 * つないだ内容をもう一度つなぐことになる。
 */
export function releaseIncomingOfflineLeaf(mine: Leaf): { leaf: Leaf; combined: boolean } | null {
  const theirs = incoming
  if (!theirs || failed) return null
  const leaf = reconcileOfflineLeaf(base, mine, theirs)
  const combined = !isSameOfflineLeaf(leaf, mine) && !isSameOfflineLeaf(leaf, theirs)
  const needsWrite = wroteWhileHolding || !isSameOfflineLeaf(leaf, theirs)
  incoming = null
  wroteWhileHolding = false
  // base は DB に保存されたレコードだけにする。合わせた内容は、下の書き込みが成功した
  // 時点で base になる。先に base にすると、書き込みが失敗した場合、次の相手の内容を
  // 「相手だけが変えた」とみなして、このタブの内容を捨ててしまう
  base = theirs
  baseSequence = ++sequence
  if (needsWrite) void writeOfflineLeaf(leaf)
  return { leaf, combined }
}

/**
 * オフラインリーフを読む。レコードがなければ null。
 * 読めなかった場合は例外を投げる（「レコードなし」と区別し、上書きを防ぐため）。
 */
export async function readOfflineLeaf(): Promise<StoredOfflineLeaf | null> {
  const db = await openOfflineDb()
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(OFFLINE_DB_STORE, 'readonly')
      .objectStore(OFFLINE_DB_STORE)
      .get(OFFLINE_LEAF_ID)
    request.onsuccess = () => resolve((request.result as StoredOfflineLeaf) ?? null)
    request.onerror = () => reject(request.error)
  })
}
