/**
 * メディア同期層: 結果の型と、設定・トークンの判定（#242・#383・#417）
 *
 * 入口は `api/media.ts`（ここの公開は入口から再公開する）。アップロード・保留キューは `media/upload.ts`、
 * 取得・キャッシュは `media/fetch-cache.ts`。
 */

import type { Settings } from '../../types'
import { getSyncTarget } from '../../sync/sync-target'
import type { MediaProvider } from './media-url'

// ============================================
// 結果型（i18n メッセージは後続 Issue の UI が errorKind から引く）
// ============================================

export type MediaErrorKind =
  | 'not_configured' // token / repoName 未設定
  | 'format_not_allowed' // 形式ホワイトリスト外
  | 'size_exceeded' // 100MB 超
  | 'repo_unavailable' // メディアリポの確認・lazy 作成に失敗
  | 'invalid_url' // raw URL としてパースできない
  | 'fetch_failed' // 認証付き取得に失敗
  | 'storage_failed' // pending キュー書き込み（IndexedDB）に失敗・タイムアウト
  | 'file_unreadable' // File の実体を読めない（Flatpak 等サンドボックスのドラッグ/貼り付け #354）

export type MediaUploadResult =
  | {
      ok: true
      /** 確定 raw URL（アップロード完了を待たずに埋め込みに使える） */
      url: string
      /**
       * 実アップロードの背景タスク。解決値: true=即時アップロード完了 /
       * false=キュー保留（オフライン or 失敗、online 復帰でリトライ）。
       * 呼び出し側は url を即挿入し、このプロミスの解決で完了/保留トーストを出す。
       */
      uploadDone: Promise<boolean>
    }
  | { ok: false; errorKind: MediaErrorKind; httpStatus?: number }

export type MediaFetchResult =
  | { ok: true; data: ArrayBuffer }
  | { ok: false; errorKind: MediaErrorKind; httpStatus?: number }

/**
 * 設定の同期先のメディアの置き場が使える（認識できる同期先 + その同期先のトークン）かを判定する。
 * 置き場を設定から決める操作（添付・取り込みのアップロード・ライブラリの一覧と削除・容量）の入口の判定。
 * UI 側（添付フロー）が事前判定に使えるよう export する（#243 レビュー nit-3）。
 * GitHub は `owner/repo`（URL 形式でも可）と `settings.token`。先頭スラッシュ（"/repo"）・末尾スラッシュ
 * （"owner/"）・3 段以上は弾く。GitLab は `settings.gitlabToken`。
 *
 * URL から始まる操作（表示の取得・保留のアップロードのやり直し）はこれを見ない。URL の同期先のトークン
 * （`hasMediaToken`）だけで決める（E-2・#384）。設定の同期先が未設定・別の同期先でも、トークンのある
 * 同期先の URL は表示し、保留はその URL の置き場へ上げる
 */
export function isMediaConfigured(settings: Settings): boolean {
  const target = getSyncTarget(settings)
  return target.provider !== null && target.token !== ''
}

/**
 * URL の同期先のトークンがあるか（設計書 E-2: 解析した URL は、その同期先のトークンがあるときだけ
 * 認証付きで取りに行く）。設定の同期先が GitHub でも、ノートに残った GitLab の URL は `gitlabToken` で読む
 */
export function hasMediaToken(settings: Settings, provider: MediaProvider): boolean {
  return Boolean(provider === 'gitlab' ? settings.gitlabToken : settings.token)
}
