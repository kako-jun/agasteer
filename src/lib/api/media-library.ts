/**
 * メディアライブラリ同期層（副作用層: 一覧取得・削除）(#250)
 *
 * メディア添付リポ `{owner}/{repo}-media` の一覧取得と削除を担う。
 * media.ts（アップロード/取得）と同じ結果オブジェクト契約（throw しない・
 * errorKind を返す）に従う。純粋な変換（アイテム→MediaAsset・形式フィルタ）は
 * media/library.ts に分離している。
 *
 * 肥大を避けて一覧・削除は media.ts の sibling モジュールに置く
 * （1 モジュール ≈400 行の目安）。api/index.ts が両方を re-export する。
 * この層は media.ts に依存するが、media.ts はこの層に依存しない（一方向）。
 * 同期先への通信は `api/remote` のメディアの操作（`list`・`remove`・`collapseHistory`）だけを通す（#383 PR 11a）。
 */

import type { Settings } from '../types'
import { isMediaConfigured, boundIdb, type MediaErrorKind } from './media'
import { createMediaRemote } from './remote/media-remote'
import { mapTreeToMediaAssets, type MediaAsset } from './media/library'
import { deleteCachedMedia, deletePendingMedia } from '../data/media-storage'

// 取り込んだ MediaAsset をこの層の公開型としても再輸出する（UI は media-library から引く）
export type { MediaAsset }

export type MediaListResult =
  | {
      ok: true
      assets: MediaAsset[]
      /**
       * Trees API の応答が上限（エントリ 100,000 件 / 7MB）で切り詰められたか（#258）。
       * true のとき一覧は一部のみ。UI は「一部のみ表示」を明示する（silent cap 禁止）
       */
      truncated: boolean
    }
  | { ok: false; errorKind: MediaErrorKind; httpStatus?: number }

export type MediaDeleteResult =
  | { ok: true }
  | { ok: false; errorKind: MediaErrorKind; httpStatus?: number }

/**
 * メディアリポ直下のアセット一覧を取得する（手順は同期先のメディアの操作 `list`）。
 *
 * #258: GitHub は Git Trees API（`GET /git/trees/HEAD`、非 recursive）。GitLab は非 recursive の
 * `repository/tree` を keyset で最後まで（大きさは返らないので、アセットの size は null。#383 PR 11b）。
 * Contents API のディレクトリ一覧は 1000 件で黙って切れる（silent cap）が、
 * Trees API は全件返り、上限超過は truncated フラグで検知できる。
 * - ref に HEAD を使うのは default branch 追従のため（Contents API の既定と同じ挙動）
 * - メディアはルート直下フラット配置の契約なので recursive は不要。非 recursive は
 *   ルートツリーだけを返すため、（ユーザーが手動でフォルダを作った異常系でも）
 *   ネストした大量エントリで応答が肥大したり truncated が誤発火したりしない
 *
 * - 未設定（token / `owner/repo` 形式でない）は not_configured。
 * - まだ添付が 0 件（GitHub の 409 = 空リポ、リポ未作成）は成功・空配列（`empty`）。
 * - GitHub の 404 は「リポ未作成」と「ref/tree 解決失敗」を区別できない。黙って空を返すと
 *   実在する全アセットが見えない silent failure に化けるため、リポ自体の存在を
 *   確認して未作成のときだけ空として扱う（それ以外は fetch_failed → 再試行導線）。
 * - それ以外の HTTP エラー・ネットワークエラー・タイムアウト（#262）も fetch_failed。
 */
export async function listMediaAssets(settings: Settings): Promise<MediaListResult> {
  if (!isMediaConfigured(settings)) {
    return { ok: false, errorKind: 'not_configured' }
  }
  try {
    const remote = createMediaRemote(settings)
    const mediaRepo = remote.repoPath
    const listed = await remote.list(mediaRepo)
    switch (listed.kind) {
      case 'empty':
        return { ok: true, assets: [], truncated: false }
      case 'unsupported':
        return { ok: false, errorKind: 'not_configured' }
      case 'failed':
        return { ok: false, errorKind: 'fetch_failed', httpStatus: listed.httpStatus }
      case 'unexpected':
        // HTTP は成功したが応答が想定と違う（GitLab の途中のページ）。ステータスは付けない（#384）
        return { ok: false, errorKind: 'fetch_failed' }
      case 'ok':
        return {
          ok: true,
          assets: mapTreeToMediaAssets(listed.entries, (fileName) => remote.buildUrl(fileName)),
          truncated: listed.truncated,
        }
    }
  } catch (error) {
    console.error('listMediaAssets failed:', error)
    return { ok: false, errorKind: 'fetch_failed' }
  }
}

/**
 * メディアアセット 1 件を削除する（同期先のメディアの操作 `remove`。GitHub は Contents API DELETE、sha 必須）。
 * 成功後、ローカルの mediaCache / mediaPending から該当エントリを evict する
 * （best-effort。リモート削除は既に成立しているため evict 失敗は無視する）。
 */
export async function deleteMediaAsset(
  settings: Settings,
  path: string,
  sha: string
): Promise<MediaDeleteResult> {
  if (!isMediaConfigured(settings)) {
    return { ok: false, errorKind: 'not_configured' }
  }
  try {
    const remote = createMediaRemote(settings)
    const mediaRepo = remote.repoPath
    // #262: ユーザー起点の操作なのでチェーンは塞がないが、ストール時に
    // 削除ボタンが無期限にぶら下がらないよう同じ 30 秒で有限化する
    const removed = await remote.remove({ repoPath: mediaRepo, path }, sha)
    if (removed.kind === 'unsupported') {
      return { ok: false, errorKind: 'not_configured' }
    }
    if (removed.kind === 'failed') {
      return { ok: false, errorKind: 'fetch_failed', httpStatus: removed.httpStatus }
    }
    // 履歴を残さないコミット方式（#250）: 削除コミットも親なしスナップショットに
    // 置き換える。これで削除したファイルの実体が履歴に残らず、容量が実際に減る。
    // best-effort（失敗・並行変更検知・畳めない同期先はスキップしても削除自体は成立。次回の変更時に畳まれる）。
    // 応答の本文読みは上限つき（ストールで削除 UI を無限に待たせない）
    if (removed.mutation) {
      await remote.collapseHistory(mediaRepo, removed.mutation)
    }
    // メディアはリポルート直下なので path = filename。cache は rawUrl、pending は filename がキー。
    // IDB 操作は有限化する（#261: allSettled は 1 件でも settle しない要素があると
    // 永遠に解決せず、削除ボタンがぶら下がったままになる）
    const rawUrl = remote.buildUrl(path)
    await Promise.allSettled([
      boundIdb(deleteCachedMedia(rawUrl), 'deleteCachedMedia'),
      boundIdb(deletePendingMedia(path), 'deletePendingMedia'),
    ])
    return { ok: true }
  } catch (error) {
    console.error('deleteMediaAsset failed:', error)
    return { ok: false, errorKind: 'fetch_failed' }
  }
}

/**
 * メディアリポの容量の目安（バイト）を読む（設定画面の説明。設計書 E-1）。
 * GitLab だけが値を返す（`statistics.repository_size`。遅れて更新される）。GitHub は履歴を畳むので
 * 通信せずに null。未設定・読めない・通信の例外も null（説明は数字なしの文になる）。例外を投げない
 */
export async function readMediaRepositorySize(settings: Settings): Promise<number | null> {
  if (!isMediaConfigured(settings)) return null
  try {
    return await createMediaRemote(settings).readRepositorySize()
  } catch (error) {
    console.warn('readMediaRepositorySize failed:', error)
    return null
  }
}
