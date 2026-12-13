/**
 * メディア同期層（副作用層: pending キュー・キャッシュ・直列化）(#242)
 *
 * メディア添付は notes リポとは別の `{owner}/{repo}-media` プライベートリポ（GitLab は同じ namespace の
 * `{project}-media` プロジェクト。#383 PR 11b）に保存する。
 * ワールド（WorldType）とは独立したサブシステムであり、Push/Pull フローには関与しない。
 * 純粋層（命名・検証・base64・LRU・URL の形式）は media/ 配下に分離している（github/ の分割パターン踏襲）。
 * このファイルは入口で、本体は役割ごとに media/ 配下に分けている（#417）: 結果の型と設定・トークンの判定は
 * `media/config.ts`、確保・アップロード・保留キューの再送は `media/upload.ts`、取得・キャッシュは
 * `media/fetch-cache.ts`。外からはこれまでどおり `api/media` から読み込む。
 * 同期先への通信は `api/remote` のメディアの操作（`MediaRemote`）だけを通す（#383 PR 11a）。
 * リクエストと応答の読み方は `api/remote/github-media.ts`（GitHub）・`api/remote/gitlab-media.ts`（GitLab）にある。
 *
 * - アップロードは「enqueue → URL 即返し → 背景で直列アップロード → 失敗/オフラインは online 復帰でリトライ」
 * - raw URL は内容 SHA-256 から即時確定するため、呼び出し元はアップロード完了を待たずに URL を得る
 * - 取得は URL を解析し（ホストで同期先を決める。`media/media-url.ts`）、その同期先の API を認証付きで叩く。
 *   GitHub は Contents API（Accept: application/vnd.github.raw）。raw.githubusercontent.com への
 *   直接 fetch は private リポでは CORS/認証とも通らない（#190 実測）。GitLab は
 *   `files/:file/raw?ref=<既定ブランチ>`（Web の raw URL は叩かない。#383 PR 11b）
 * - URL から始まる操作（アップロードの続き・取得）は、その URL の同期先のトークンがあるときだけ通信する
 *   （トークンを別のホストへ送らない。設計書 E-2）
 */

// ============================================
// 本体の再公開（役割ごとに media/ 配下へ分けた。#417）
// ============================================

export type { MediaErrorKind, MediaUploadResult, MediaFetchResult } from './media/config'
export { isMediaConfigured, hasMediaToken } from './media/config'
export {
  ensureMediaRepo,
  uploadMedia,
  retryPendingUploads,
  initMediaOnlineRetry,
} from './media/upload'
export { fetchMedia, resolveMedia } from './media/fetch-cache'

// ============================================
// 分離モジュールの再公開（media-library.ts・テストの単一参照点）
// ============================================

// 閾値と算出は純粋層 media/timeouts.ts、HTTP ヘルパは media/http.ts に分離している。
// 履歴を残さないコミット方式（#250）は GitHub の手順なので api/remote/github-media-history.ts（#383）
export {
  MEDIA_API_TIMEOUT_MS,
  MEDIA_IDB_TIMEOUT_MS,
  MEDIA_PUT_TIMEOUT_BASE_MS,
  MEDIA_PUT_MIN_BYTES_PER_SEC,
  calcMediaPutTimeoutMs,
  raceWithTimeout,
  boundIdb,
} from './media/timeouts'
export { fetchWithTimeout, readJsonWithTimeout } from './media/http'
