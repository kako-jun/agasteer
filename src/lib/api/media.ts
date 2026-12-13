/**
 * メディア同期層（副作用層: pending キュー・キャッシュ・直列化）(#242)
 *
 * メディア添付は notes リポとは別の `{owner}/{repo}-media` プライベートリポ（GitLab は同じ namespace の
 * `{project}-media` プロジェクト。#383 PR 11b）に保存する。
 * ワールド（WorldType）とは独立したサブシステムであり、Push/Pull フローには関与しない。
 * 純粋層（命名・検証・base64・LRU・URL の形式）は media/ 配下に分離している（github/ の分割パターン踏襲）。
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

import type { Settings } from '../types'
import { getSyncTarget } from '../sync/sync-target'
import { sha256Hex, buildMediaFileName } from './media/naming'
import { parseMediaUrl, type MediaLocation, type MediaProvider } from './media/media-url'
import { validateMedia } from './media/validation'
import { shouldCacheMediaSize, selectCacheEvictions } from './media/lru'
import { boundIdb } from './media/timeouts'
import { createMediaRemote } from './remote/media-remote'
import type { MediaFileRemote, MediaRemote } from './remote/media-types'
import {
  putPendingMedia,
  getPendingMedia,
  getAllPendingMedia,
  deletePendingMedia,
  getCachedMedia,
  putCachedMedia,
  deleteCachedMedia,
  getAllCachedMediaMeta,
  type MediaPendingItem,
} from '../data/media-storage'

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

// ============================================
// メディアリポの lazy 作成
// ============================================

/**
 * メディアリポ `{owner}/{repo}-media` の存在を確認し、無ければ lazy 作成する
 * （手順は同期先のメディアの操作 `ensureRepo`。GitHub は private + auto_init、GitLab は同じ namespace に
 * private + README 付きで作り、セッション内で確認済みのリポは通信しない）。
 *
 * target 省略時は設定の同期先と settings.repoName から導出する。
 * uploadPendingItem は item.url 由来の同期先とフルネームを渡す
 * （リポ切替と重なっても URL・存在確認・アップロード先が構造的に一致する）。
 * その同期先のトークンが無ければ通信せず not_configured（E-2）。
 */
export async function ensureMediaRepo(
  settings: Settings,
  target?: { provider: MediaProvider; repoPath: string }
): Promise<{ ok: boolean; errorKind?: MediaErrorKind; httpStatus?: number }> {
  // URL から確保するときは、その URL の同期先のトークンだけを見る（設定の同期先によらない。E-2・#384）
  if (target ? !hasMediaToken(settings, target.provider) : !isMediaConfigured(settings)) {
    return { ok: false, errorKind: 'not_configured' }
  }
  try {
    let remote: MediaFileRemote
    let repoPath: string
    if (target) {
      remote = createMediaRemote(settings, target.provider)
      repoPath = target.repoPath
    } else {
      const bound = createMediaRemote(settings)
      remote = bound
      repoPath = bound.repoPath
    }
    const ensured = await remote.ensureRepo(repoPath)
    if (ensured.kind === 'ok') {
      return { ok: true }
    }
    if (ensured.kind === 'unsupported') {
      return { ok: false, errorKind: 'not_configured' }
    }
    if (ensured.kind === 'unexpected') {
      // HTTP は成功していて、ステータスでは表せない（GitLab の確保で応答の中身が想定と違う）
      return { ok: false, errorKind: 'repo_unavailable' }
    }
    return { ok: false, errorKind: 'repo_unavailable', httpStatus: ensured.httpStatus }
  } catch (error) {
    console.error('ensureMediaRepo failed:', error)
    return { ok: false, errorKind: 'repo_unavailable' }
  }
}

// ============================================
// アップロード（enqueue → URL 即返し → 背景アップロード）
// ============================================

// 実アップロードは URL 確定後に背景で直列実行する。
// GitHub の Contents API は default branch へ直接コミットするため、同一リポへの
// 並行 PUT は 409 になりうる。グローバルに直列化して衝突を避ける。
// チェーン経路の全 fetch にはタイムアウト（#252）、全 IndexedDB 操作にも
// タイムアウト（#261: boundIdb）が入っており、1 件のストールで以後の
// 背景アップロードが止まり続けることはない。
let uploadChain: Promise<unknown> = Promise.resolve()

/**
 * メディアファイルをアップロードする。URL 確定＝完了を待たず即返す。
 *
 * 1. 形式・サイズ検証（この層で強制）
 * 2. 内容 SHA-256 からファイル名・raw URL を確定
 * 3. pending キューに enqueue（この時点で URL は IndexedDB に永続化される。
 *    アプリを閉じても次回 initMediaOnlineRetry が拾うため、挿入した URL は孤児化しない）
 * 4. enqueue 完了で即返す。実アップロードは待たず背景で直列実行し uploadDone として返す
 *    （オフラインは即 false 解決＝キュー保留。online 復帰でリトライ）
 */
export async function uploadMedia(file: File, settings: Settings): Promise<MediaUploadResult> {
  if (!isMediaConfigured(settings)) {
    return { ok: false, errorKind: 'not_configured' }
  }
  const validationError = validateMedia(file.name, file.size)
  if (validationError) {
    return { ok: false, errorKind: validationError }
  }

  // File 実体の読み取り段階。サンドボックス（Flatpak 版ブラウザのドラッグ/貼り付け等）では
  // File の実体を読めず NotFoundError になる。IndexedDB の失敗とは別物なので区別する（#354）
  // 窓口の作成（設定の読み取り）は、移す前の URL の組み立て（`getSyncTarget`）と同じくこの try の中に置く。
  // ここでの例外は今までどおり file_unreadable になる
  let data: ArrayBuffer
  let filename: string
  let remote: MediaRemote
  try {
    data = await file.arrayBuffer()
    const hash = await sha256Hex(data)
    filename = buildMediaFileName(new Date(), hash, file.name)
    remote = createMediaRemote(settings)
  } catch (error) {
    console.error('Media file read failed:', error)
    return { ok: false, errorKind: 'file_unreadable' }
  }

  // `buildUrl` の呼び出しだけを分ける。URL を作れない同期先（今は無い。GitHub・GitLab の組み立ては
  // 文字列の連結だけで投げない）が足されても、他の操作の「未対応」と同じく not_configured にする
  // （file_unreadable に化けさせない）
  let url: string
  try {
    url = remote.buildUrl(filename)
  } catch (error) {
    console.warn('Media URL build failed:', error)
    return { ok: false, errorKind: 'not_configured' }
  }
  const item: MediaPendingItem = {
    filename,
    url,
    data,
    size: data.byteLength,
    mimeType: file.type,
    enqueuedAt: Date.now(),
  }

  try {
    // #261: enqueue の IDB 書き込みがハングすると uploadMedia が永遠に返らず、
    // 添付ループ（attachMediaFiles）ごと止まる。有限化して storage_failed に落とす。
    // タイムアウト後に書き込みが遅延成立した場合、URL 未挿入のアイテムが pending に
    // 残りリトライでアップロードされうるが、ライブラリに「未参照」として現れ削除できる
    await boundIdb(putPendingMedia(item), 'putPendingMedia')
  } catch (error) {
    // IndexedDB 書き込み失敗。pending に実体が残らないため
    // URL を返さず失敗にする（結果オブジェクト契約: この層は throw しない）
    console.error('Media enqueue failed:', error)
    return { ok: false, errorKind: 'storage_failed' }
  }

  // オフラインは即時試行せずキュー保留（online 復帰でリトライ）。チェーンも塞がない
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { ok: true, url: item.url, uploadDone: Promise.resolve(false) }
  }
  const uploadDone = uploadChain.then(() => uploadPendingItem(item, settings))
  // チェーン末尾は成否を飲み込み次のアップロードを止めない
  uploadChain = uploadDone.then(
    () => undefined,
    () => undefined
  )
  return { ok: true, url: item.url, uploadDone }
}

/**
 * pending アイテム 1 件のアップロードを試みる。成功したらキューから除去しキャッシュに載せる。
 * 失敗（オフライン・API エラー）は false を返し、キューに残す（online 復帰でリトライ）。
 */
async function uploadPendingItem(item: MediaPendingItem, settings: Settings): Promise<boolean> {
  // アップロード先は実行時の settings.repoName ではなく item.url から導出する。
  // リポ切替とリトライが重なっても、埋め込んだ URL とアップロード先が構造的に一致する
  const parsed = parseMediaUrl(item.url)
  if (!parsed) {
    // createMediaRemote().buildUrl 由来の URL は必ずパースできる。到達したら pending の破損
    console.warn('Media pending item has an unparseable URL (skipped):', item.url)
    return false
  }
  // 存在確認・lazy 作成も item.url 由来の同期先・リポに対して行う（その同期先のトークンが無ければ pending に残す）
  const ensured = await ensureMediaRepo(settings, parsed)
  if (!ensured.ok) {
    return false
  }
  const remote = createMediaRemote(settings, parsed.provider)
  return uploadToRemote(remote, parsed, item)
}

/** 確保済みのメディアリポへ 1 件を置き、キューから除去してキャッシュに載せる（uploadPendingItem の続き） */
async function uploadToRemote(
  remote: MediaFileRemote,
  parsed: MediaLocation,
  item: MediaPendingItem
): Promise<boolean> {
  try {
    // 内容アドレス dedup: ファイル名に内容ハッシュを含むため、同名が既にあれば同内容。
    // アップロード自体をスキップしてキューだけ掃除する。
    // GitHub は object メディアタイプで確かめる: 既定の JSON 表現は 1MB 超の
    // 既存ファイルに 403（too_large）を返すため、1MB 超のアイテムが永遠に
    // dedup できず pending に残り続ける（object は 1〜100MB でも 200 + content 空で返る）。
    // タイムアウトで中断した PUT がサーバ側では完了していた場合の回収経路でもある（#252）
    const exists = await remote.exists(parsed)
    if (exists.kind === 'failed' || exists.kind === 'unsupported') {
      return false
    }
    if (exists.kind === 'absent') {
      // アップロードはボディが大きい（base64 で元サイズの約 4/3）ため、
      // サイズ比例のタイムアウトで正当な低速アップロードを誤中断しない。
      // 注: abort はクライアント側の待機を切るだけで、サーバ側では PUT の
      // コミットが完了していることがあり得る。その場合チェーンは前進済みなので
      // 次アイテムの PUT が同一リポで並行し 409 になり得るが、409 は
      // false（pending 残置）→ リトライで回収され、アイテム自身も次回の
      // 存在チェック 200 で dedup される。#247 の直列化不変条件は
      // 「恒久ブロックしない」ためにこの限定的な劣化を受容する（#252）。
      // 同名パスの並行作成（GitHub の 422）は同名=同内容なので成功扱い（mutation は null）
      const uploaded = await remote.upload(parsed, { fileName: item.filename, data: item.data })
      if (uploaded.kind !== 'ok') {
        return false
      }
      // 履歴を残さないコミット方式（#250）: アップロードが作ったコミットを、同じ tree を
      // 指す親なしコミットに即置き換え、リポを常に 1 コミットに保つ。
      // 応答からコミットが取れないケース（422 race・本文ストール等）は
      // スキップ（履歴が残るだけで、次回の変更時にまとめて畳まれる）
      if (uploaded.mutation) {
        // バッチ最適化: 自分の後ろにまだ pending が残っているなら畳みを後続に
        // 委ねる（中間の畳みは最後の 1 回に完全に包含されるため、複数添付で
        // 3×(N-1) 回の無駄な API 呼び出しを避ける）。キューが失敗等で
        // 途切れた場合も、次に成功した変更の畳みが履歴をまとめて回収する
        const others = (await boundIdb(getAllPendingMedia(), 'getAllPendingMedia')).filter(
          (pendingItem) => pendingItem.filename !== item.filename
        )
        if (others.length === 0) {
          const collapsed = await remote.collapseHistory(parsed.repoPath, uploaded.mutation)
          if (collapsed === 'skipped_head_moved') {
            // 並行変更を検知した＝どこかのデバイスの force 差し替えと交錯した
            // 可能性がある。自ファイルが HEAD から落とされていないか確認し、
            // 見えなければ dequeue せず pending に残す（リトライが dedup 経由で
            // 再アップロードして自己修復する）。ここで黙って dequeue すると、
            // アップロード成功済みのファイルが誰にも再送されず消失し得る
            const verified = await remote.exists(parsed)
            if (verified.kind === 'absent') {
              console.warn(
                'Media upload was clobbered by a concurrent history collapse; keeping it pending for retry:',
                item.filename
              )
              return false
            }
          }
        }
      }
    }
    // #261: dequeue の IDB 削除がハングすると uploadDone が settle せずチェーンが
    // 恒久ウェッジする（#252 と同型の head-of-line blocking）。有限化して false
    // （pending 残置）に落とす。アップロード自体は成立済みなので、リトライは
    // 存在チェック 200 の dedup で dequeue だけをやり直す
    await boundIdb(deletePendingMedia(item.filename), 'deletePendingMedia')
    // アップロード済みデータを手元にも残す（20MB 超はキャッシュしない）
    await cacheMedia(item.url, item.data)
    return true
  } catch (error) {
    console.warn('Media upload failed (kept in pending queue):', error)
    return false
  }
}

// ============================================
// pending キューのリトライ
// ============================================

/**
 * online イベントは短時間に多重発火しうる（#203 と同様）ため in-flight ガードを置く。
 * 期限つきフラグにはしない: この関数内の await は fetch（#252）・IndexedDB（#261）
 * とも全てタイムアウトで有限化されており、finally が必ず走る＝フラグが恒久的に
 * 立ちっぱなしになる経路が構造的にない。期限奪還を足すと、正当に長い
 * リトライ（大容量 × 複数件のサイズ比例 PUT タイムアウト）と並行して二重ループが
 * 走り、同一リポへの並行 PUT（409 の温床）を自ら作ってしまう
 */
let retryInFlight = false

/**
 * pending キューの全アイテムを古い順にアップロード試行する。
 */
export async function retryPendingUploads(
  settings: Settings
): Promise<{ attempted: number; uploaded: number }> {
  // 保留は URL ごとの置き場へ上げる（uploadPendingItem）。どの同期先のトークンも無ければ何もしない（#384）
  if (retryInFlight || !(hasMediaToken(settings, 'github') || hasMediaToken(settings, 'gitlab'))) {
    return { attempted: 0, uploaded: 0 }
  }
  retryInFlight = true
  try {
    // #261: 素の getAll がハングすると finally に到達せず、以後の全リトライが
    // in-flight ガードで弾かれ続ける（pending キューが永遠にドレインできない）
    const items = await boundIdb(getAllPendingMedia(), 'getAllPendingMedia')
    let uploaded = 0
    for (const item of items) {
      if (await uploadPendingItem(item, settings)) {
        uploaded++
      }
    }
    return { attempted: items.length, uploaded }
  } catch (error) {
    console.warn('retryPendingUploads failed:', error)
    return { attempted: 0, uploaded: 0 }
  } finally {
    retryInFlight = false
  }
}

/**
 * online 復帰時に pending キューを自動リトライするリスナーを登録する。
 * initApp から 1 回だけ呼ぶ。戻り値は解除関数。
 * 登録時にも一度リトライを蹴る（前セッション積み残しの回収。
 * in-flight ガード・内容アドレス dedup 済みのため冪等）。
 */
export function initMediaOnlineRetry(getSettings: () => Settings): () => void {
  const handler = () => {
    void retryPendingUploads(getSettings())
  }
  window.addEventListener('online', handler)
  handler()
  return () => window.removeEventListener('online', handler)
}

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
async function cacheMedia(url: string, data: ArrayBuffer): Promise<void> {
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
