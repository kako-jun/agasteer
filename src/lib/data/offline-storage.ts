/**
 * オフラインリーフの IndexedDB 読み書き（#325）
 *
 * オフラインリーフは GitHub と無関係なメモなので、リポに依存しない専用 DB
 * （`agasteer/offline`）に端末で 1 つだけ持つ。共有 DB（`agasteer/shared`）に同居させない
 * のは、版上げすると旧版のタブが共有 DB を開き直せなくなるため。
 *
 * GitHub から復元できないため、変更のたびに保存する（デバウンスしない）。
 *
 * 書き込み順の保証: 書き込む内容は呼び出し時点の引数ではなく「transaction を作る時点で
 * 最後に渡された内容」。DB を開くのを待った古い呼び出しが後から transaction を作っても、
 * 新しい内容を古い内容で上書きしない。readwrite transaction は作成順に実行される。
 */

import type { Leaf } from '../types'
import { OFFLINE_LEAF_ID } from '../utils/offline'

const DB_NAME = 'agasteer/offline'
const DB_VERSION = 1
export const OFFLINE_DB_STORE = 'offline'
const OPEN_TIMEOUT_MS = 5000

let openDb: IDBDatabase | null = null
let openingDb: Promise<IDBDatabase> | null = null
/** 書き込み完了をまだ確認できていない最新内容（失敗した場合も残る） */
let unsaved: Leaf | null = null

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

function putLatest(db: IDBDatabase): Promise<void> {
  const leaf = unsaved
  if (!leaf) return Promise.resolve()
  // 接続が閉じかけている場合はここで同期的に例外になる
  const tx = db.transaction(OFFLINE_DB_STORE, 'readwrite')
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => {
      if (unsaved === leaf) unsaved = null
      resolve()
    }
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'))
  })
  tx.objectStore(OFFLINE_DB_STORE).put(leaf)
  // 背景化の直後でも早くコミットされるよう、明示的に確定する（未対応環境では自動コミット）
  tx.commit?.()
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

function logWriteError(error: unknown): void {
  console.error('Failed to persist offline leaf:', error)
}

/** オフラインリーフを保存する。leaf は呼び出し後に変更しないこと。例外は投げない */
export function writeOfflineLeaf(leaf: Leaf): Promise<void> {
  unsaved = leaf
  return writeLatest().catch(logWriteError)
}

/** 書き込み完了を確認できていない内容（失敗分を含む）があれば書き直す */
export function flushOfflineWrites(): Promise<void> {
  return unsaved ? writeLatest().catch(logWriteError) : Promise.resolve()
}

/**
 * オフラインリーフを読む。レコードがなければ null。
 * 読めなかった場合は例外を投げる（「レコードなし」と区別し、上書きを防ぐため）。
 */
export async function readOfflineLeaf(): Promise<Leaf | null> {
  const db = await openOfflineDb()
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(OFFLINE_DB_STORE, 'readonly')
      .objectStore(OFFLINE_DB_STORE)
      .get(OFFLINE_LEAF_ID)
    request.onsuccess = () => resolve((request.result as Leaf) ?? null)
    request.onerror = () => reject(request.error)
  })
}
