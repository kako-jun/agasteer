/**
 * メディア同期層: 取得とキャッシュ（#242・#383・#417）
 *
 * 入口は `api/media.ts`（`fetchMedia`・`resolveMedia` は入口から再公開する）。
 * `cacheMedia` はアップロードの続き（`media/upload.ts`）からも使うが、入口からは公開しない。
 * - 取得は URL を解析し（ホストで同期先を決める。`media/media-url.ts`）、その同期先の API を認証付きで叩く。
 *   GitHub は Contents API（Accept: application/vnd.github.raw）。raw.githubusercontent.com への
 *   直接 fetch は private リポでは CORS/認証とも通らない（#190 実測）。GitLab は
 *   `files/:file/raw?ref=<既定ブランチ>`（Web の raw URL は叩かない。#383 PR 11b）
 * - URL の同期先のトークンがあるときだけ通信する（トークンを別のホストへ送らない。設計書 E-2）
 */

import type { Settings } from '../../types'
import { parseMediaUrl } from './media-url'
import { shouldCacheMediaSize, selectCacheEvictions } from './lru'
import { boundIdb } from './timeouts'
import { createMediaRemote } from '../remote/media-remote'
import {
  getPendingMedia,
  getCachedMedia,
  putCachedMedia,
  deleteCachedMedia,
  getAllCachedMediaMeta,
} from '../../data/media-storage'
import { hasMediaToken, type MediaFetchResult } from './config'

// ============================================
// 取得（fetch / resolve）
// ============================================

/**
 * メディア URL のメディアを認証付きで取得する。
 * URL を解析して（ホストで同期先を決める）、その同期先のメディアの操作 `fetchFile` で取る
 * （GitHub は Contents API・Accept: application/vnd.github.raw）。
 * branch は指定せず default branch を使う（auto_init 作成直後でも default branch は
 * アカウント設定依存。詳細下記）。
 *
 * 構造的契約（#264）: raw URL のブランチセグメント（常に `main`）は**意図的にこの
 * fetch に使わない**（ref パラメータを付けない・git ref としても渡さない）。
 * `parseMediaUrl` の結果はブランチを持たない（型で守る）。このリクエストは常にリポの
 * default branch を対象にする。アップロード（PUT contents・branch 未指定）・
 * 一覧（git/trees/HEAD）も同じく default branch 追従なので、今はブランチが
 * 一致していて壊れていない（第三の経路として履歴の畳み込み
 * （`api/remote/github-media-history.ts`）は `recordMediaDefaultBranch` で捕捉した実際の default
 * branch 名を明示的に git ref API へ渡す方式で、同じく追従している）。
 *
 * 警告: 将来 URL のブランチセグメントを ref パラメータや git ref としてこの fetch に
 * 使うよう「修正」しないこと。メディアリポは `POST /user/repos` + auto_init で
 * 作られ、default branch はユーザーの GitHub 設定依存（古いアカウントは
 * master のままの場合がある）。URL のブランチ（常に main）を渡すと、
 * default branch が master のアカウントで 404 になる。
 */
export async function fetchMedia(url: string, settings: Settings): Promise<MediaFetchResult> {
  const parsed = parseMediaUrl(url)
  if (!parsed) {
    return { ok: false, errorKind: 'invalid_url' }
  }
  // その URL の同期先のトークンが無ければ通信しない（トークンを別のホストへ送らない。E-2）。
  // 設定の同期先（未設定・別の同期先）は見ない（#384）
  if (!hasMediaToken(settings, parsed.provider)) {
    return { ok: false, errorKind: 'not_configured' }
  }
  try {
    // #262: ヘッダ到着までを 30 秒で有限化（失敗時はプレビューの「再試行」UI が受ける）。
    // #264: URL のブランチは使わない（ref 未指定 = default branch 追従の構造的契約。詳細は上の関数 JSDoc）
    const fetched = await createMediaRemote(settings, parsed.provider).fetchFile(parsed)
    if (fetched.kind === 'unsupported') {
      return { ok: false, errorKind: 'not_configured' }
    }
    if (fetched.kind === 'failed') {
      return { ok: false, errorKind: 'fetch_failed', httpStatus: fetched.httpStatus }
    }
    return { ok: true, data: fetched.data }
  } catch (error) {
    console.error('fetchMedia failed:', error)
    return { ok: false, errorKind: 'fetch_failed' }
  }
}

/**
 * raw URL からメディアの実体を解決する。解決順: pending → cache → 認証 fetch。
 * fetch 成功時は 20MB 以下なら LRU キャッシュに載せる（fire-and-forget。
 * キャッシュは補助機構であり、書き込み完了を待たずに手元のデータを即座に返す。
 * cacheMedia は内部で全エラーを catch し reject しないため unhandledRejection にはならない）。
 */
export async function resolveMedia(url: string, settings: Settings): Promise<MediaFetchResult> {
  const parsed = parseMediaUrl(url)
  if (!parsed) {
    return { ok: false, errorKind: 'invalid_url' }
  }

  // 1. pending: 未アップロードでもローカルにデータがある（オフライン直後の表示用）
  // IDB ルックアップは有限化する（#261: ハングでプレビューが無限スピナーにならず、
  // 次のティア＝キャッシュ/認証 fetch へフォールバックする）
  try {
    const pending = await boundIdb(getPendingMedia(parsed.path), 'getPendingMedia')
    if (pending) {
      return { ok: true, data: pending.data }
    }
  } catch (error) {
    console.warn('Media pending lookup failed (falling back to cache/fetch):', error)
  }

  // 2. cache: ヒット時は lastAccessedAt を更新して LRU 順位を上げる（best-effort）
  try {
    const cached = await boundIdb(getCachedMedia(url), 'getCachedMedia')
    if (cached) {
      // fire-and-forget なのでハングしても待ちは生じないが、orphan Promise が
      // エントリのクロージャを保持し続けないよう有限化の方針を揃える
      // （ここは boundIdb への生の IDB 呼び出しなので外側 .catch() で拾う。
      // 下の cacheMedia は呼び出し先の関数内部で catch 済みなので void で足りる）
      boundIdb(putCachedMedia({ ...cached, lastAccessedAt: Date.now() }), 'putCachedMedia').catch(
        (error) => {
          console.warn('Media cache touch failed (ignored):', error)
        }
      )
      return { ok: true, data: cached.data }
    }
  } catch (error) {
    console.warn('Media cache lookup failed (falling back to fetch):', error)
  }

  // 3. 認証付き fetch
  const result = await fetchMedia(url, settings)
  if (result.ok) {
    // fire-and-forget: キャッシュは補助機構。書き込み完了を待たず、手元の
    // データを即座に返す（#269: IDB がハングしても読み取りパスを塞がない）
    void cacheMedia(url, result.data)
  }
  return result
}

/**
 * メディアをキャッシュに載せる（best-effort）。
 * 1 件 20MB 超はキャッシュせず、総量 200MB を超える分は LRU で追い出す。
 */
export async function cacheMedia(url: string, data: ArrayBuffer): Promise<void> {
  if (!shouldCacheMediaSize(data.byteLength)) {
    return
  }
  try {
    // #261: キャッシュ書き込み系の IDB ハングは、チェーン経路（uploadPendingItem）
    // では uploadDone を settle させず背景アップロードを恒久停止させ、取得経路
    // （resolveMedia）ではプレビュー解決を無限待ちにする。全て有限化する
    const metas = (await boundIdb(getAllCachedMediaMeta(), 'getAllCachedMediaMeta')).filter(
      (meta) => meta.url !== url
    )
    for (const evictUrl of selectCacheEvictions(metas, data.byteLength)) {
      await boundIdb(deleteCachedMedia(evictUrl), 'deleteCachedMedia')
    }
    await boundIdb(
      putCachedMedia({ url, data, size: data.byteLength, lastAccessedAt: Date.now() }),
      'putCachedMedia'
    )
  } catch (error) {
    // キャッシュは補助機構。失敗しても本流（アップロード/取得）は成立している
    console.warn('Media cache write failed (ignored):', error)
  }
}
