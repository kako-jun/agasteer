/**
 * オフラインリーフの IndexedDB 読み書き（#325）
 *
 * オフラインリーフは GitHub から復元できないため、変更のたびに保存する（デバウンスしない）。
 * 保存先はリポのキーで明示する。「現在開いている DB」に暗黙で書くと、リポ切替の途中に
 * 切替前の内容が切替先へ入るため。
 *
 * 書き込み順の保証: 書き込む内容は呼び出し時点の引数ではなく「transaction を作る時点で
 * そのリポに対して最後に渡された内容」。DB を開くのを待った古い呼び出しが後から
 * transaction を作っても、新しい内容を古い内容で上書きしない。readwrite transaction は
 * 作成順に実行されるので、後から作った transaction ほど新しい内容を持つ。
 */

import type { Leaf } from '../types'
import { OFFLINE_STORE, openRepoDb, peekOpenRepoDb } from './storage'
import { OFFLINE_LEAF_ID } from '../utils/offline'

/** リポごとの、書き込み完了をまだ確認できていない最新内容（失敗した場合も残る） */
const unsaved = new Map<string, Leaf>()
/** DB を開いている最中の書き込み（キー入力ごとに接続を増やさない） */
const opening = new Map<string, Promise<void>>()

function putLatest(db: IDBDatabase, repoKey: string): Promise<void> {
  const leaf = unsaved.get(repoKey)
  if (!leaf) return Promise.resolve()
  // 接続が閉じかけている場合はここで同期的に例外になる
  const tx = db.transaction(OFFLINE_STORE, 'readwrite')
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => {
      if (unsaved.get(repoKey) === leaf) unsaved.delete(repoKey)
      resolve()
    }
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'))
  })
  tx.objectStore(OFFLINE_STORE).put(leaf)
  // 背景化の直後でも早くコミットされるよう、明示的に確定する（未対応環境では自動コミット）
  tx.commit?.()
  return done
}

function writeLatest(repoKey: string): Promise<void> {
  // 開いている接続があれば、await を挟まずに transaction を作る
  const current = peekOpenRepoDb(repoKey)
  if (current) {
    try {
      return putLatest(current, repoKey)
    } catch (error) {
      console.warn('Current DB is unusable for the offline leaf; reopening:', error)
    }
  }
  const inFlight = opening.get(repoKey)
  if (inFlight) return inFlight
  // 対象リポの DB が開かれていない（切替途中など）: 一時接続で書く
  const promise = openRepoDb(repoKey).then(
    (db) => {
      opening.delete(repoKey)
      try {
        return putLatest(db, repoKey)
      } finally {
        // close() は作成済みの transaction の完了を待ってから閉じる
        db.close()
      }
    },
    (error) => {
      opening.delete(repoKey)
      throw error
    }
  )
  opening.set(repoKey, promise)
  return promise
}

/** 指定リポのオフラインリーフを保存する。leaf は呼び出し後に変更しないこと */
export function writeOfflineLeaf(repoKey: string, leaf: Leaf): Promise<void> {
  unsaved.set(repoKey, leaf)
  return writeLatest(repoKey).catch((error) => {
    console.error('Failed to persist offline leaf:', error)
  })
}

/** 書き込み完了を確認できていないオフラインリーフ（失敗分を含む）を書き直す */
export async function flushOfflineWrites(): Promise<void> {
  await Promise.all(
    Array.from(unsaved.keys(), (repoKey) =>
      writeLatest(repoKey).catch((error) => {
        console.error('Failed to persist offline leaf:', error)
      })
    )
  )
}

/**
 * 指定リポのオフラインリーフを読む。レコードがなければ null。
 * 読めなかった場合は例外を投げる（「レコードなし」と区別し、上書きを防ぐため）。
 * 未保存の内容がメモリに残っていれば、DB より新しいのでそれを返す。
 */
export async function readOfflineLeaf(repoKey: string): Promise<Leaf | null> {
  const pending = unsaved.get(repoKey)
  if (pending) {
    void writeOfflineLeaf(repoKey, pending)
    return pending
  }
  const current = peekOpenRepoDb(repoKey)
  const db = current ?? (await openRepoDb(repoKey))
  try {
    return await new Promise<Leaf | null>((resolve, reject) => {
      const request = db.transaction(OFFLINE_STORE, 'readonly').objectStore(OFFLINE_STORE)
      const get = request.get(OFFLINE_LEAF_ID)
      get.onsuccess = () => resolve((get.result as Leaf) ?? null)
      get.onerror = () => reject(get.error)
    })
  } finally {
    if (!current) db.close()
  }
}
