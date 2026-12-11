/**
 * LocalStorage操作
 * アプリケーションデータの永続化を担当
 *
 * #131: リポジトリ単位の名前空間化
 * - IndexedDB は per-repo DB (`agasteer/db/<sanitized>`) に分割
 * - fonts / backgrounds は共有DB (`agasteer/shared`) に分離
 * - localStorage は `{ settings, globalState, byRepo }` 構造
 */

import type {
  Settings,
  Note,
  Leaf,
  ThemeType,
  CustomFont,
  CustomBackground,
  Locale,
} from '../types'
import { getLocaleFromNavigator } from 'svelte-i18n'
import {
  AUTO_PUSH_INTERVAL_DEFAULT_SEC,
  REMOTE_CHECK_INTERVAL_DEFAULT_MIN,
} from '../sync/constants'
import { normalizeAutoPushIntervalSec, normalizeRemoteCheckIntervalMin } from '../sync/intervals'
import { encryptToken, decryptToken, isEncryptedToken, obfuscateToken } from '../utils/crypto'
import { getSyncTarget, type RepoKey } from '../sync/sync-target'

/**
 * ストレージエラークラス
 * IndexedDBの操作に関するエラーを種類別に分類
 *
 * @internal data 層内部用（storage.ts / metadata-storage.ts 間の共有。barrel 経由で公開されているが data/ 外からの利用は想定しない）
 */
export class StorageError extends Error {
  public readonly type: 'db_open' | 'db_blocked' | 'db_upgrade' | 'db_operation' | 'db_closed'

  constructor(
    type: StorageError['type'],
    message: string,
    public readonly originalError?: unknown
  ) {
    super(message)
    this.name = 'StorageError'
    this.type = type
  }

  /**
   * ユーザー向けメッセージのi18nキーを返す
   */
  getMessageKey(): string {
    switch (this.type) {
      case 'db_open':
        return 'storage.dbOpen'
      case 'db_blocked':
        return 'storage.dbBlocked'
      case 'db_upgrade':
        return 'storage.dbUpgrade'
      case 'db_operation':
        return 'storage.dbOperation'
      case 'db_closed':
        return 'storage.dbClosed'
      default:
        return 'storage.dbError'
    }
  }
}

// LocalStorage（単一キーに統合）
const STORAGE_KEY = 'agasteer'
const THEME_OPTIONS: ThemeType[] = ['yomi', 'campus', 'greenboard', 'whiteboard', 'dotsD', 'dotsF']

/**
 * グローバル状態（リポに依存しない永続化データ）
 */
export interface GlobalState {
  tourShown: boolean
  saveGuideShown: boolean
  pwaInstallDismissedAt?: number // PWAインストールバナー却下時刻（7日間cooldown用）
}

const defaultGlobalState: GlobalState = {
  tourShown: false,
  saveGuideShown: false,
  pwaInstallDismissedAt: undefined,
}

/**
 * キャッシュの状態（#321）。独立した2つの真偽値で、記録が無ければどちらも false。
 * - pulledOnce: Pull で全件がそろったことがある。Pull の成功と、変更なしでない Push の成功（#332 B）で立つ
 * - cacheBroken: 欠けうる。Pull がキャッシュを消す直前と、キャッシュの保存の失敗で立ち、
 *   全件を保存し直せたら下ろす
 */
export interface CacheState {
  pulledOnce: boolean
  cacheBroken: boolean
}

/**
 * リポジトリ単位の永続化状態
 */
export interface PerRepoState {
  isDirty: boolean
  lastKnownCommitSha?: string | null // 最後に同期したリモートHEAD commit SHA（stale検出用）
  pushInFlightAt?: number // Push API呼び出し中のタイムスタンプ（スリープによるレスポンス消失検出用）
  /**
   * Pull で全件がそろったことがある（#321。CacheState）の世代。PULLED_GEN と同じときだけ「そろったことがある」。
   * 旧キー `pulledOnce`（世代なし）は読まない。#332 D 以前のアーカイブのキャッシュは最後に同期したコミットより
   * 古いことがあり（旧版は Pull でアーカイブ未ロードのキャッシュを更新しなかった）、更新後の最初の起動で
   * 各リポが 1 回 Pull し直してそろえる
   */
  pulledGen?: number
  /** IndexedDB のキャッシュが欠けうる（#321。CacheState） */
  cacheBroken?: boolean
  lastPulledPushCount?: number // 直近同期済みの pushCount（skip 起動時の統計復元用）
}

/** pulledGen の現行の世代（#332 D で 2。旧キー pulledOnce は世代 1 相当で無効） */
const PULLED_GEN = 2

const defaultPerRepoState: PerRepoState = {
  isDirty: false,
}

/**
 * LocalStorage全体の構造（#131以降）
 */
interface StorageData {
  settings: Settings
  globalState: GlobalState
  byRepo: Record<string, PerRepoState>
}

/**
 * 保存キー（RepoKey）を DB 名に使える形にサニタイズする
 * 例: "kako-jun/notes" -> "kako-jun__notes"
 *
 * GitHub のキーは `<owner>/<repo>` 形式で、
 * owner/repo 名に使える文字は英数字・`-`・`_`・`.` のみ。
 * したがって `/` だけを置換すれば衝突のない一意な DB 名になる。
 * （GitLab のキーは `gitlab.com~group~project`。`~` を含み GitHub のキーとは衝突しない）
 */
function sanitizeRepoKey(repoKey: string): string {
  return repoKey.replace(/\//g, '__')
}

/**
 * currentRepoKey() は高頻度で呼ばれるため、保存キーだけを軽量に
 * キャッシュして localStorage の全 JSON パースを避ける。
 * loadStorageData()/saveStorageData() を通るたびに更新される。
 * undefined は「未初期化」、null は「設定済みだが repoName 空」を表す。
 * キャッシュに入れるのは `settings.repoName`（URL かもしれない保存値）そのものでなく、
 * `getSyncTarget(settings).key`（#378。設計書 §1.9・§2.3）。
 */
let cachedRepoKey: RepoKey | null | undefined = undefined

function updateRepoNameCache(repoName: string | null | undefined): void {
  cachedRepoKey = getSyncTarget({ repoName: repoName ?? '' }).key
}

/**
 * settings.value を loadStorageData/saveStorageData を経由せずに直接代入した場合
 * （例: 起動時の Object.assign(settings.value, loadedSettings)）に呼び、
 * cachedRepoKey が stale にならないようにするための外部入口。
 * 呼び出し側は `getSyncTarget(settings).key` を渡す（URL の保存値をそのまま渡さない）。
 */
export function syncRepoNameCache(key: RepoKey | null | undefined): void {
  cachedRepoKey = key ?? null
}

/**
 * LocalStorage全体を読み込む
 */
function loadStorageData(): StorageData {
  const stored = localStorage.getItem(STORAGE_KEY)
  let corruptBackedUp = false
  if (stored) {
    try {
      const parsed = JSON.parse(stored) as Partial<StorageData> & {
        state?: Partial<PerRepoState & GlobalState>
      }
      // 新形式を優先。旧形式は state を捨てる（#131 で後方互換なし）
      const merged: StorageData = {
        settings: { ...defaultSettings, ...(parsed.settings ?? {}) } as Settings,
        globalState: { ...defaultGlobalState, ...(parsed.globalState ?? {}) },
        byRepo: parsed.byRepo ?? {},
      }
      updateRepoNameCache(merged.settings.repoName)
      return merged
    } catch (error) {
      // #208: silent fallback だと「初回起動」と「JSON 破損」が見分けられず、
      // ヒント再表示や token/repoName 消失の原因追跡が不可能になる。
      // raw を別キーに退避してから初期化することで、後から開発者ツールで
      // 「本当に消えた」のか「読めなかった」のかを切り分けられるようにする。
      // 同一ミリ秒で複数回 throw した場合のキー衝突を避けるためランダム suffix を付与する。
      // 衝突して前回 raw を上書きすると診断材料を失うため、衝突確率を実質ゼロにする。
      const randomSuffix = Math.random().toString(36).slice(2, 6)
      const backupKey = `${STORAGE_KEY}-corrupt-${Date.now()}-${randomSuffix}`
      try {
        localStorage.setItem(backupKey, stored)
        corruptBackedUp = true
      } catch {
        // 退避すら失敗（quota 等）→ 諦める。少なくとも console.error は残る。
      }
      console.error(
        corruptBackedUp
          ? `localStorage parse failed; raw saved as "${backupKey}"`
          : `localStorage parse failed; raw backup failed, "${STORAGE_KEY}" not replaced`,
        error
      )
    }
  }

  const browserLocale = getLocaleFromNavigator()
  const detectedLocale: Locale = browserLocale?.startsWith('ja') ? 'ja' : 'en'

  const fallback: StorageData = {
    settings: { ...defaultSettings, locale: detectedLocale },
    globalState: { ...defaultGlobalState },
    byRepo: {},
  }
  if (corruptBackedUp) {
    // 退避できた壊れた値は既定値で置き換える（残すと読み込みのたびに退避キーが増える）。
    // 退避できなかった場合は、唯一の raw なのでここでは上書きしない。
    try {
      saveStorageData(fallback)
    } catch (error) {
      console.error('Failed to reset corrupted localStorage:', error)
    }
  }
  updateRepoNameCache(fallback.settings.repoName)
  return fallback
}

/**
 * LocalStorage全体を保存
 */
function saveStorageData(data: StorageData): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
  updateRepoNameCache(data.settings.repoName)
}

// metadata の IndexedDB 永続化（DB定義・読み書き）は src/lib/data/metadata-storage.ts を参照。

// IndexedDB 設定
const DB_VERSION = 2 // #242 で mediaPending/mediaCache を追加（v1→v2 は store 追加のみの後方互換移行）
const LEAVES_STORE = 'leaves'
const NOTES_STORE = 'notes'
const ARCHIVE_LEAVES_STORE = 'archiveLeaves'
const ARCHIVE_NOTES_STORE = 'archiveNotes'
// メディア同期層（#242）。アクセサは media-storage.ts に分離し、ここでは store 定義のみ持つ
export const MEDIA_PENDING_STORE = 'mediaPending'
export const MEDIA_CACHE_STORE = 'mediaCache'
const FONTS_STORE = 'fonts'
const BACKGROUNDS_STORE = 'backgrounds'

const SHARED_DB_NAME = 'agasteer/shared'
// v2: diagLog store 追加（#317）
const SHARED_DB_VERSION = 2
// バグレポート用診断ログ（#317）。アクセサは diagnostics/log-store.ts に分離し、ここでは store 定義のみ持つ
export const DIAG_LOG_STORE = 'diagLog'

export const defaultSettings: Settings = {
  token: '',
  repoName: '',
  repoHistory: [],
  theme: 'yomi',
  toolName: 'Agasteer',
  locale: 'en', // デフォルトは英語
  vimMode: false, // デフォルトはVimモードオフ
  linedMode: true, // デフォルトは罫線モードオン
  cursorTrailEnabled: true, // デフォルトはカーソルトレイルオン
  mediaOptimizeImages: true, // デフォルトは添付画像の自動最適化オン (#243)
  autoPushIntervalSec: AUTO_PUSH_INTERVAL_DEFAULT_SEC, // 自動 Push の間隔（秒）(#346)
  remoteCheckIntervalMin: REMOTE_CHECK_INTERVAL_DEFAULT_MIN, // リモート確認の間隔（分）(#346)
}

/**
 * テーマ名の正規化（旧テーマ名の互換性対応）
 */
function normalizeTheme(theme: string): ThemeType {
  if (theme === 'dots' || theme === 'dots1') return 'dotsD'
  if (theme === 'dots2') return 'dotsF'
  if (!THEME_OPTIONS.includes(theme as ThemeType)) return defaultSettings.theme
  return theme as ThemeType
}

/** 暗号化して保存するトークンのフィールド（GitHub・GitLab。#378 §3.2）。両方に同じ処理をかける */
const TOKEN_FIELDS = ['token', 'gitlabToken'] as const
type TokenField = (typeof TOKEN_FIELDS)[number]

/**
 * 設定を読み込む（非同期版）
 * トークンが暗号化されている場合は復号する
 */
export async function loadSettings(): Promise<Settings> {
  const data = loadStorageData()
  const settings = { ...defaultSettings, ...data.settings }
  settings.theme = normalizeTheme(settings.theme)
  // #346: 壊れた保存値（空・文字・負・小数・極端に大きい値）は許容範囲に直す。2 つは独立に補正する
  settings.autoPushIntervalSec = normalizeAutoPushIntervalSec(settings.autoPushIntervalSec)
  settings.remoteCheckIntervalMin = normalizeRemoteCheckIntervalMin(settings.remoteCheckIntervalMin)

  // 暗号化されたトークンを復号（トークンのフィールドは TOKEN_FIELDS の全部に同じ処理をかける）
  for (const field of TOKEN_FIELDS) {
    const value = settings[field]
    if (value && isEncryptedToken(value)) {
      settings[field] = await decryptToken(value)
    }
  }

  return settings
}

/**
 * 設定を保存
 * トークンを暗号化してLocalStorageに保存する
 * 暗号化は非同期のため、暗号化完了後にLocalStorageを再更新する
 */
export function saveSettings(settings: Settings): void {
  const data = loadStorageData()
  const settingsForStorage = { ...settings }

  // トークンが平文（暗号化プレフィックスなし）のフィールド。トークンのフィールドは
  // TOKEN_FIELDS の全部に同じ処理をかける（片方だけ処理が漏れないように 1 か所に持つ。#378）
  const plainFields = TOKEN_FIELDS.filter((field) => {
    const value = settingsForStorage[field]
    return !!value && !isEncryptedToken(value)
  })

  if (plainFields.length > 0) {
    // #208: 暗号化中の race 窓で token を空文字に上書きしない。
    //   従来は「初回入力時は token='' で先に save」していたため、
    //   暗号化完了前にタブ終了/スリープ/別の saveSettings が走ると
    //   「repoName はあるが token だけ空」中間状態が永続化していた。
    //   今は「token フィールドは既存の暗号文を維持したまま、token 以外を即時保存」
    //   → 暗号化完了後にまとめて token を commit する方式に変える。
    const plainValues = new Map<TokenField, string>()
    for (const field of plainFields) {
      plainValues.set(field, settingsForStorage[field] as string)
      const previous = data.settings?.[field]
      const previousEncrypted = previous && isEncryptedToken(previous) ? previous : ''
      // 既存の暗号文を維持（初回入力時は空のまま）。空文字で上書きしない。
      settingsForStorage[field] = previousEncrypted
    }
    data.settings = settingsForStorage
    saveStorageData(data)

    // 非同期で暗号化してから、そのトークンのフィールドだけを commit
    // NOTE: この非同期処理と他のsaveSettings呼び出しの間にレースコンディションの可能性があるが、
    // トークン変更は低頻度のため現状は許容する
    for (const [field, plain] of plainValues) {
      encryptToken(plain)
        .then((encrypted) => {
          const freshData = loadStorageData()
          freshData.settings = { ...freshData.settings, [field]: encrypted }
          saveStorageData(freshData)
        })
        .catch((err) => {
          console.error('Failed to encrypt token, using obfuscation fallback:', err)
          // 暗号化失敗時は難読化で保存（平文をlocalStorageに入れない）
          const freshData = loadStorageData()
          freshData.settings = { ...freshData.settings, [field]: obfuscateToken(plain) }
          saveStorageData(freshData)
        })
    }
  } else {
    // 既に暗号化済み or トークン空 → そのまま保存
    data.settings = settingsForStorage
    saveStorageData(data)
  }
}

// ============================================
// グローバル状態アクセサ
// ============================================

function updateGlobalState(partial: Partial<GlobalState>): void {
  const data = loadStorageData()
  data.globalState = { ...data.globalState, ...partial }
  saveStorageData(data)
}

/**
 * ツアー表示済みフラグを取得
 */
export function isTourShown(): boolean {
  return loadStorageData().globalState.tourShown
}

/**
 * ツアー表示済みフラグを設定
 */
export function setTourShown(shown: boolean): void {
  updateGlobalState({ tourShown: shown })
}

/**
 * 保存ガイド表示済みフラグを取得
 */
export function isSaveGuideShown(): boolean {
  return loadStorageData().globalState.saveGuideShown ?? false
}

/**
 * 保存ガイド表示済みフラグを設定
 */
export function setSaveGuideShown(shown: boolean): void {
  updateGlobalState({ saveGuideShown: shown })
}

/**
 * PWAインストールバナー却下時刻を取得
 */
export function getPwaInstallDismissedAt(): number | undefined {
  return loadStorageData().globalState.pwaInstallDismissedAt
}

/**
 * PWAインストールバナー却下時刻を設定
 */
export function setPwaInstallDismissedAt(timestamp: number | undefined): void {
  updateGlobalState({ pwaInstallDismissedAt: timestamp })
}

/**
 * PWAインストールバナーを表示すべきか判定（7日間cooldown）
 */
export function shouldShowPwaInstallBanner(): boolean {
  const dismissedAt = getPwaInstallDismissedAt()
  if (dismissedAt === undefined) return true
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000
  if (Date.now() - dismissedAt < SEVEN_DAYS_MS) return false
  // cooldown期間が過ぎたら記録をクリア
  setPwaInstallDismissedAt(undefined)
  return true
}

// ============================================
// リポ単位の状態アクセサ
// ============================================

/**
 * 現在のリポの保存キー（`getSyncTarget(settings).key`）を返す。未設定時は null。
 *
 * 高頻度に呼ばれるため、キャッシュ未初期化時のみ localStorage を読み込み、
 * 以降は loadStorageData()/saveStorageData() を通るたびに更新される
 * キャッシュから返す。
 *
 * export: metadata-storage.ts の getPersistedMetadata/setPersistedMetadata が
 * 同じキャッシュを共有するために使う（#295 S4）。
 *
 * @internal data 層内部用（storage.ts / metadata-storage.ts 間の共有。barrel 経由で公開されているが data/ 外からの利用は想定しない）
 */
export function currentRepoKey(): RepoKey | null {
  if (cachedRepoKey === undefined) {
    // まだ一度も localStorage を読んでいない場合のみ読み込む。
    // 読み込み自体が updateRepoNameCache を呼ぶため、以降は localStorage を触らない。
    loadStorageData()
  }
  return cachedRepoKey ?? null
}

/**
 * 指定リポの状態を読む。存在しなければデフォルト。
 */
function getPerRepoState(repoKey: RepoKey): PerRepoState {
  const data = loadStorageData()
  return { ...defaultPerRepoState, ...(data.byRepo[repoKey] ?? {}) }
}

/**
 * 指定リポの状態を部分更新する。
 */
export function setPerRepoState(repoKey: RepoKey, patch: Partial<PerRepoState>): void {
  const data = loadStorageData()
  const current = { ...defaultPerRepoState, ...(data.byRepo[repoKey] ?? {}) }
  data.byRepo[repoKey] = { ...current, ...patch }
  saveStorageData(data)
}

/**
 * 現在リポの状態を部分更新する。repoName 未設定なら何もしない。
 */
function updateCurrentRepoState(patch: Partial<PerRepoState>): void {
  const key = currentRepoKey()
  if (!key) return
  setPerRepoState(key, patch)
}

/**
 * ダーティフラグを取得（現在リポ。起動時チェック用）
 *
 * `settings.repoName` 未設定（GitHub未連携）の場合は常に false を返す。
 * per-repo slot は repoName をキーに引くため、未設定時は参照先がなく、
 * dirty復元もスキップする仕様。ユーザーが設定画面からリポを指定すると
 * 以降このフラグが該当 slot を参照する。
 */
export function getPersistedDirtyFlag(): boolean {
  const key = currentRepoKey()
  if (!key) return false
  return getPerRepoState(key).isDirty
}

/**
 * ダーティフラグを設定（現在リポ）
 */
export function setPersistedDirtyFlag(isDirty: boolean): void {
  updateCurrentRepoState({ isDirty })
}

/**
 * キャッシュの状態（#321。CacheState）。
 * 書く側は、Pull の途中で設定上のリポが切り替わっても別のリポに記録しないよう、リポ名を明示して渡す。
 */
export function getPersistedCacheState(repoKey: RepoKey | null): CacheState {
  const state = repoKey ? getPerRepoState(repoKey) : undefined
  return {
    pulledOnce: state?.pulledGen === PULLED_GEN,
    cacheBroken: state?.cacheBroken === true,
  }
}

export function setPersistedCacheBroken(repoKey: RepoKey | null, cacheBroken: boolean): void {
  if (!repoKey) return
  setPerRepoState(repoKey, { cacheBroken })
}

export function setPersistedPulledOnce(repoKey: RepoKey | null): void {
  if (!repoKey) return
  setPerRepoState(repoKey, { pulledGen: PULLED_GEN })
}

/**
 * キャッシュの保存に失敗した。中身が古いまま最後の同期コミットだけが進みうるので「欠けうる」と記録する。
 * 記録も書けない場合（localStorage が満杯など）はログだけ残し、保存の失敗はそのまま呼び出し元へ返す。
 * 一度下ろした記録（false）を true にする書き込みは値が短くなるので、満杯でも通る
 */
function recordCacheSaveFailure(repoKey: RepoKey | null): void {
  if (!repoKey) return
  try {
    setPersistedCacheBroken(repoKey, true)
  } catch (error) {
    console.error('Failed to record the cache save failure:', error)
  }
}

/**
 * このタブのメモリの lastKnownCommitSha を返す関数（#332 F）。storage.ts はストアを import できない
 * （循環）ので、persistence-effects が登録する。未登録なら基準は書かない。
 * リポ切替・rehydrate 中など、メモリの値がどのリポのものか確かでないときは null を返す
 */
let cacheCommitShaSource: (() => string | null) | null = null

export function setCacheCommitShaSource(source: (() => string | null) | null): void {
  cacheCommitShaSource = source
}

/**
 * キャッシュの内容を書いたタブが、その基準コミットも記録する（#332 F）。
 * 複数タブで内容（IndexedDB）と基準（localStorage）を別々のタブが書くと、再起動後に
 * 内容と基準が食い違い、別のタブが追加した項目が「手元の削除」に見える。
 *
 * 内容の保存が成功した後に呼ぶ（内容が先、基準が後）。書かない場合:
 * - メモリの値が null（記録を消さない）／取得元が未登録／rehydrate 中（取得元が null を返す）
 * - 保存先のリポ（保存開始時に固定した repoName）が、完了時に開いている DB・設定のリポと違う
 *   （旧リポのメモリを新リポの記録に書かない）
 * 記録の書き込みに失敗しても、保存自体は成功のまま（ログだけ残す。基準が古いままなら stale になるだけ）
 */
function recordCacheCommitSha(repoKey: RepoKey | null): void {
  if (!repoKey || !cacheCommitShaSource) return
  if (currentDbRepoKey !== repoKey || currentRepoKey() !== repoKey) return
  try {
    const sha = cacheCommitShaSource()
    if (!sha) return
    if (getPerRepoState(repoKey).lastKnownCommitSha === sha) return
    setPerRepoState(repoKey, { lastKnownCommitSha: sha })
  } catch (error) {
    console.error('Failed to record the commit of the saved cache:', error)
  }
}

/**
 * 現在の DB の1つの store を全件置き換える。失敗したら「欠けうる」と記録する。
 * 記録するリポは、保存先の DB のもの（リポ切替の保留中は、設定のリポ名と食い違う）。
 * 成功したら、このタブのメモリの基準コミットも記録する（#332 F）
 */
async function saveCacheStore<T extends { id: string }>(
  storeName: string,
  items: T[]
): Promise<void> {
  const repoKey = currentDbRepoKey ?? currentRepoKey()
  try {
    const db = await getCurrentDb()
    await replaceAllInStore<T>(db, storeName, items)
  } catch (error) {
    recordCacheSaveFailure(repoKey)
    throw error
  }
  recordCacheCommitSha(repoKey)
}

/**
 * lastKnownCommitShaを取得（現在リポ。起動時の復元用）
 */
export function getPersistedCommitSha(): string | null {
  const key = currentRepoKey()
  if (!key) return null
  return getPerRepoState(key).lastKnownCommitSha ?? null
}

/**
 * lastKnownCommitShaを保存（現在リポ）
 */
export function setPersistedCommitSha(sha: string | null): void {
  updateCurrentRepoState({ lastKnownCommitSha: sha })
}

/**
 * Pull成功時の pushCount を取得（現在リポ。起動時の統計復元用）
 */
export function getPersistedLastPulledPushCount(): number | null {
  const key = currentRepoKey()
  if (!key) return null
  return getPerRepoState(key).lastPulledPushCount ?? null
}

/**
 * Pull成功時の pushCount を保存（現在リポ）
 */
export function setPersistedLastPulledPushCount(pushCount: number): void {
  updateCurrentRepoState({ lastPulledPushCount: pushCount })
}

/**
 * Push飛行中フラグを取得（現在リポ。スリープによるレスポンス消失検出用）
 */
export function getPushInFlightAt(): number | undefined {
  const key = currentRepoKey()
  if (!key) return undefined
  return getPerRepoState(key).pushInFlightAt
}

/**
 * Push飛行中フラグを設定（現在リポ）
 */
export function setPushInFlightAt(timestamp: number | undefined): void {
  updateCurrentRepoState({ pushInFlightAt: timestamp })
}

// ============================================
// IndexedDB (per-repo + shared)
// ============================================

// DB接続監視用のコールバック
let onDbClosedCallback: (() => void) | null = null

/**
 * DB接続が予期せず閉じられたときのコールバックを設定
 */
export function setOnDbClosed(callback: (() => void) | null): void {
  onDbClosedCallback = callback
}

// 現在の per-repo DB ハンドル（キャッシュ）
let currentDb: IDBDatabase | null = null
let currentDbRepoKey: RepoKey | null = null
let currentDbPromise: Promise<IDBDatabase> | null = null
// 連続リポ切替で古い open() の resolve が後着して currentDb を上書きする
// レースを防ぐため epoch を導入する。setCurrentRepo を呼ぶたびに加算し、
// open() 完了時に自分の epoch が最新でなければ破棄する。
let currentDbEpoch = 0

// 共有DB (fonts, backgrounds)
let sharedDb: IDBDatabase | null = null
let sharedDbPromise: Promise<IDBDatabase> | null = null

function perRepoDbName(repoKey: RepoKey): string {
  return `agasteer/db/${sanitizeRepoKey(repoKey)}`
}

/**
 * 現在アクティブなリポの DB ハンドルを取得する
 * setCurrentRepo 未呼び出しの場合は現在の設定の保存キー（currentRepoKey()）から自動で設定する
 *
 * export はメディア同期層のアクセサ（media-storage.ts）用（#242）。
 * それ以外のモジュールは storage.ts / media-storage.ts の公開関数を経由すること。
 */
export async function getCurrentDb(): Promise<IDBDatabase> {
  if (currentDb && currentDbRepoKey) {
    return currentDb
  }
  if (currentDbPromise) {
    return currentDbPromise
  }
  const key = currentDbRepoKey ?? currentRepoKey()
  if (!key) {
    throw new StorageError('db_open', 'No repository configured: cannot open per-repo IndexedDB')
  }
  currentDbRepoKey = key
  currentDbPromise = openPerRepoDB(key).then((db) => {
    currentDb = db
    currentDbPromise = null
    return db
  })
  try {
    return await currentDbPromise
  } catch (error) {
    currentDbPromise = null
    throw error
  }
}

/**
 * 現在の per-repo DB を指定リポに切り替える
 * 既に開いている DB は閉じ、新しい DB を開く
 *
 * 連続呼び出し対応: epoch を採番し、open() 完了時に自分の epoch が最新で
 * なければ結果を破棄する（古い promise が後着して currentDb を上書きする
 * のを防ぐ）。
 */
export async function setCurrentRepo(repoKey: RepoKey): Promise<void> {
  if (currentDbRepoKey === repoKey && currentDb) {
    return
  }
  // 既存 DB をクローズ
  if (currentDb) {
    try {
      currentDb.close()
    } catch (error) {
      console.warn('Failed to close previous DB:', error)
    }
  }
  currentDb = null
  currentDbPromise = null
  currentDbRepoKey = repoKey
  const myEpoch = ++currentDbEpoch
  const promise = openPerRepoDB(repoKey).then((db) => {
    if (myEpoch !== currentDbEpoch) {
      // 自分より新しい setCurrentRepo 呼び出しがあった → この結果は破棄する。
      try {
        db.close()
      } catch (error) {
        console.warn('Failed to close stale DB handle:', error)
      }
      throw new StorageError('db_open', 'setCurrentRepo superseded by newer call')
    }
    currentDb = db
    currentDbPromise = null
    return db
  })
  currentDbPromise = promise
  try {
    await promise
  } catch (error) {
    // superseded は正常なキャンセル扱い。呼び出し元には「古い切替」であることを伝える。
    if (myEpoch !== currentDbEpoch) {
      return
    }
    throw error
  }
}

/**
 * 現在の per-repo DB を閉じてハンドルをクリアする
 */
export function closeCurrentRepoDb(): void {
  if (currentDb) {
    try {
      currentDb.close()
    } catch (error) {
      console.warn('Failed to close current DB:', error)
    }
  }
  currentDb = null
  currentDbPromise = null
  currentDbRepoKey = null
  // 進行中の open() が後着で上書きするのを防ぐ
  currentDbEpoch++
}

/**
 * per-repo IndexedDBを開く（leaves / notes / archive 用）
 * エラー時は最大3回リトライする
 * タイムアウト付きでハングを防止
 */
async function openPerRepoDB(repoKey: RepoKey, retryCount = 0): Promise<IDBDatabase> {
  const MAX_RETRIES = 3
  const RETRY_DELAY_MS = 100 // 100ms, 200ms, 300ms
  const TIMEOUT_MS = 5000 // 5秒でタイムアウト
  const dbName = perRepoDbName(repoKey)

  return new Promise((resolve, reject) => {
    let settled = false
    let timeoutId: ReturnType<typeof setTimeout> | null = null

    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      if (timeoutId) {
        clearTimeout(timeoutId)
        timeoutId = null
      }
      fn()
    }

    timeoutId = setTimeout(() => {
      settle(() => {
        console.error(`IndexedDB open timed out after ${TIMEOUT_MS}ms (attempt ${retryCount + 1})`)
        if (retryCount < MAX_RETRIES) {
          setTimeout(
            async () => {
              try {
                const db = await openPerRepoDB(repoKey, retryCount + 1)
                resolve(db)
              } catch (retryError) {
                reject(retryError)
              }
            },
            RETRY_DELAY_MS * (retryCount + 1)
          )
        } else {
          reject(
            new StorageError(
              'db_open',
              `IndexedDB open timed out after ${MAX_RETRIES + 1} attempts`
            )
          )
        }
      })
    }, TIMEOUT_MS)

    const request = indexedDB.open(dbName, DB_VERSION)

    request.onblocked = () => {
      settle(() => {
        console.warn('IndexedDB is blocked by another tab')
        reject(new StorageError('db_blocked', 'Database is blocked by another tab'))
      })
    }

    request.onupgradeneeded = () => {
      const db = request.result
      try {
        if (!db.objectStoreNames.contains(LEAVES_STORE)) {
          db.createObjectStore(LEAVES_STORE, { keyPath: 'id' })
        }
        if (!db.objectStoreNames.contains(NOTES_STORE)) {
          db.createObjectStore(NOTES_STORE, { keyPath: 'id' })
        }
        if (!db.objectStoreNames.contains(ARCHIVE_LEAVES_STORE)) {
          db.createObjectStore(ARCHIVE_LEAVES_STORE, { keyPath: 'id' })
        }
        if (!db.objectStoreNames.contains(ARCHIVE_NOTES_STORE)) {
          db.createObjectStore(ARCHIVE_NOTES_STORE, { keyPath: 'id' })
        }
        // #242 (v2): メディア同期層。既存 store には触れない後方互換移行
        if (!db.objectStoreNames.contains(MEDIA_PENDING_STORE)) {
          db.createObjectStore(MEDIA_PENDING_STORE, { keyPath: 'filename' })
        }
        if (!db.objectStoreNames.contains(MEDIA_CACHE_STORE)) {
          db.createObjectStore(MEDIA_CACHE_STORE, { keyPath: 'url' })
        }
      } catch (upgradeError) {
        console.error('IndexedDB upgrade failed:', upgradeError)
        settle(() => {
          reject(new StorageError('db_upgrade', 'Database upgrade failed', upgradeError))
        })
      }
    }

    request.onsuccess = () => {
      settle(() => {
        const db = request.result
        // 別接続（新バージョンのタブ）が上位バージョンで open した時に、
        // この接続が握り続けて相手を onblocked にしないよう自ら閉じる。
        // 明示的な close() は onclose を発火しないため、参照も自分でクリアする
        db.onversionchange = () => {
          console.warn('IndexedDB version change requested by another connection; closing')
          db.close()
          if (db === currentDb) {
            currentDb = null
            currentDbPromise = null
          }
        }
        db.onclose = () => {
          console.warn('IndexedDB connection closed unexpectedly')
          // 当該 DB が現在の current DB なら参照をクリア
          if (db === currentDb) {
            currentDb = null
            currentDbPromise = null
          }
          if (onDbClosedCallback) {
            onDbClosedCallback()
          }
        }
        db.onerror = (event) => {
          console.error('IndexedDB error:', event)
        }
        resolve(db)
      })
    }

    request.onerror = () => {
      settle(async () => {
        const error = request.error
        console.error(
          `IndexedDB open failed (attempt ${retryCount + 1}/${MAX_RETRIES + 1}):`,
          error
        )
        if (retryCount < MAX_RETRIES) {
          await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * (retryCount + 1)))
          try {
            const db = await openPerRepoDB(repoKey, retryCount + 1)
            resolve(db)
          } catch (retryError) {
            reject(retryError)
          }
        } else {
          reject(
            new StorageError(
              'db_open',
              `IndexedDB failed to open after ${MAX_RETRIES + 1} attempts`,
              error
            )
          )
        }
      })
    }
  })
}

/**
 * 共有DBを開く（fonts, backgrounds 用）
 */
async function openSharedDB(): Promise<IDBDatabase> {
  // 呼び出し側（putItemShared / getItemShared / deleteItemShared / log-store）は、取得直後に
  // await を挟まず transaction() を開く。onversionchange（別タスク）による close() は
  // マイクロタスクの間に割り込めないため、閉じた接続を掴む実害は無い。
  // 接続を await をまたいで保持する呼び出し側を足す場合は、毎回この関数を呼ぶこと
  if (sharedDb) return sharedDb
  if (sharedDbPromise) return sharedDbPromise
  sharedDbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(SHARED_DB_NAME, SHARED_DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(FONTS_STORE)) {
        db.createObjectStore(FONTS_STORE, { keyPath: 'name' })
      }
      if (!db.objectStoreNames.contains(BACKGROUNDS_STORE)) {
        db.createObjectStore(BACKGROUNDS_STORE, { keyPath: 'name' })
      }
      if (!db.objectStoreNames.contains(DIAG_LOG_STORE)) {
        db.createObjectStore(DIAG_LOG_STORE, { keyPath: 'id', autoIncrement: true })
      }
    }
    request.onsuccess = () => {
      const db = request.result
      sharedDb = db
      sharedDbPromise = null
      // 今後のバージョン bump で、この接続が別タブの open を塞がないよう自ら閉じる。
      // 明示的な close() は onclose を発火しないため、参照も自分でクリアする
      db.onversionchange = () => {
        console.warn('Shared IndexedDB version change requested by another connection; closing')
        db.close()
        if (sharedDb === db) sharedDb = null
      }
      db.onclose = () => {
        if (sharedDb === db) sharedDb = null
      }
      resolve(db)
    }
    request.onerror = () => {
      sharedDbPromise = null
      reject(new StorageError('db_open', 'Shared IndexedDB failed to open', request.error))
    }
    request.onblocked = () => {
      sharedDbPromise = null
      reject(new StorageError('db_blocked', 'Shared database is blocked by another tab'))
    }
  })
  return sharedDbPromise
}

/** 共有DBハンドル（diagnostics/log-store.ts 用の公開口） */
export const getSharedDb = openSharedDB

function getAllFromStore<T>(db: IDBDatabase, storeName: string): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const store = tx.objectStore(storeName)
    const request = store.getAll()

    request.onsuccess = () => resolve((request.result as T[]) || [])
    request.onerror = () => reject(request.error)
  })
}

/**
 * IndexedDB put に渡す前に Svelte 5 の $state proxy を剥がす。
 * proxy のまま store.put() に渡すと structuredClone が内部シンボルを
 * 辿ってしまい DataCloneError: #<Object> could not be cloned が出る。
 * Note/Leaf/Settings 等の保存データは JSON セーフな素データなので、
 * JSON ラウンドトリップで安全にプレーン化できる（undefined フィールド
 * は落ちるがスキーマ上問題なし）。
 */
function toPlain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function replaceAllInStore<T extends { id: string }>(
  db: IDBDatabase,
  storeName: string,
  items: T[]
): Promise<void> {
  const plainItems = toPlain(items)
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    const store = tx.objectStore(storeName)

    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'))

    const clearReq = store.clear()
    clearReq.onsuccess = () => {
      for (const item of plainItems) {
        store.put(item)
      }
    }
  })
}

/**
 * ノートを読み込む（IndexedDB）
 */
export async function loadLeaves(): Promise<Leaf[]> {
  try {
    const db = await getCurrentDb()
    return await getAllFromStore<Leaf>(db, LEAVES_STORE)
  } catch (error) {
    console.error('Failed to load leaves from IndexedDB:', error)
    return []
  }
}

/**
 * リーフを保存
 */
export async function saveLeaves(newLeaves: Leaf[]): Promise<void> {
  try {
    await saveCacheStore<Leaf>(LEAVES_STORE, newLeaves)
  } catch (error) {
    console.error('Failed to save leaves to IndexedDB:', error)
    throw error
  }
}

/**
 * ノートを読み込む
 */
export async function loadNotes(): Promise<Note[]> {
  try {
    const db = await getCurrentDb()
    const notes = await getAllFromStore<Note>(db, NOTES_STORE)
    // orderが欠けていたら付与
    return notes.map((note, index) => (note.order === undefined ? { ...note, order: index } : note))
  } catch (error) {
    console.error('Failed to load notes from IndexedDB:', error)
    return []
  }
}

/**
 * ノートを保存
 */
export async function saveNotes(notes: Note[]): Promise<void> {
  try {
    await saveCacheStore<Note>(NOTES_STORE, notes)
  } catch (error) {
    console.error('Failed to save notes to IndexedDB:', error)
    throw error
  }
}

/**
 * 全データを削除（現在リポの notes/leaves ストアをクリア）
 * 共有ストア(fonts/bg)は影響なし
 */
export async function clearAllData(): Promise<void> {
  try {
    const db = await getCurrentDb()
    await replaceAllInStore<Leaf>(db, LEAVES_STORE, [])
    await replaceAllInStore<Note>(db, NOTES_STORE, [])
  } catch (error) {
    console.error('Failed to clear data in IndexedDB:', error)
  }
}

/**
 * アーカイブリーフを読み込む（IndexedDB）
 */
export async function loadArchiveLeaves(): Promise<Leaf[]> {
  try {
    const db = await getCurrentDb()
    return await getAllFromStore<Leaf>(db, ARCHIVE_LEAVES_STORE)
  } catch (error) {
    console.error('Failed to load archive leaves from IndexedDB:', error)
    return []
  }
}

/**
 * アーカイブリーフを保存
 */
export async function saveArchiveLeaves(newLeaves: Leaf[]): Promise<void> {
  try {
    await saveCacheStore<Leaf>(ARCHIVE_LEAVES_STORE, newLeaves)
  } catch (error) {
    console.error('Failed to save archive leaves to IndexedDB:', error)
    throw error
  }
}

/**
 * アーカイブノートを読み込む
 */
export async function loadArchiveNotes(): Promise<Note[]> {
  try {
    const db = await getCurrentDb()
    const notes = await getAllFromStore<Note>(db, ARCHIVE_NOTES_STORE)
    return notes.map((note, index) => (note.order === undefined ? { ...note, order: index } : note))
  } catch (error) {
    console.error('Failed to load archive notes from IndexedDB:', error)
    return []
  }
}

/**
 * アーカイブノートを保存
 */
export async function saveArchiveNotes(notes: Note[]): Promise<void> {
  try {
    await saveCacheStore<Note>(ARCHIVE_NOTES_STORE, notes)
  } catch (error) {
    console.error('Failed to save archive notes to IndexedDB:', error)
    throw error
  }
}

/**
 * アーカイブのキャッシュを、リポ名を確かめて読む（#332 D）。
 * リポ切替が保留される間は、設定のリポ名が新リポで、開いている DB は旧リポのままになる。
 * そのまま読むと別リポの内容を表示・送信するので、開いている DB が expectedRepo のものでなければ
 * 読まずに null を返す（読んでいる間に DB が切り替わった場合も null）。DB をまだ開いていなければ
 * 設定のリポで開くので読む
 */
export async function loadArchiveCacheForRepo(
  expectedRepo: RepoKey | null
): Promise<{ notes: Note[]; leaves: Leaf[] } | null> {
  const sameRepo = () => currentDbRepoKey === null || currentDbRepoKey === expectedRepo
  if (!sameRepo()) return null
  const [notes, leaves] = await Promise.all([loadArchiveNotes(), loadArchiveLeaves()])
  return sameRepo() ? { notes, leaves } : null
}

/**
 * アーカイブデータを削除（現在、呼び出し元なし。リポ切替では消さない: #332 C）
 */
export async function clearArchiveData(): Promise<void> {
  try {
    const db = await getCurrentDb()
    await replaceAllInStore<Leaf>(db, ARCHIVE_LEAVES_STORE, [])
    await replaceAllInStore<Note>(db, ARCHIVE_NOTES_STORE, [])
  } catch (error) {
    console.error('Failed to clear archive data in IndexedDB:', error)
  }
}

/**
 * 汎用: 共有DBへアイテム保存
 */
async function putItemShared<T>(storeName: string, item: T): Promise<void> {
  const db = await openSharedDB()
  const tx = db.transaction(storeName, 'readwrite')
  const store = tx.objectStore(storeName)
  const plainItem = toPlain(item)
  await new Promise<void>((resolve, reject) => {
    const request = store.put(plainItem)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
}

/**
 * 汎用: 共有DBからアイテム読み込み
 */
async function getItemShared<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openSharedDB()
  const tx = db.transaction(storeName, 'readonly')
  const store = tx.objectStore(storeName)
  return await new Promise<T | null>((resolve, reject) => {
    const request = store.get(key)
    request.onsuccess = () => resolve((request.result as T) || null)
    request.onerror = () => reject(request.error)
  })
}

/**
 * 汎用: 共有DBからアイテム削除
 */
async function deleteItemShared(storeName: string, key: string): Promise<void> {
  const db = await openSharedDB()
  const tx = db.transaction(storeName, 'readwrite')
  const store = tx.objectStore(storeName)
  await new Promise<void>((resolve, reject) => {
    const request = store.delete(key)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
}

/**
 * blocked 系エラーかどうか判定する（共有DBが他タブの古いバージョンに
 * ブロックされて開けないケース。現状 version=1 固定なのでほぼ起きないが、
 * 防御的にハンドルする）
 */
function isDbBlocked(error: unknown): boolean {
  return error instanceof StorageError && error.type === 'db_blocked'
}

/**
 * カスタムフォントを保存（共有DB）
 *
 * 共有DBが他タブにblockされている場合はwarnして静かに失敗させる
 * （保存できなかっただけで UI を崩さない）。load側も null 返却で
 * 同様に degrade するため、挙動を揃える。
 */
export async function saveCustomFont(font: CustomFont): Promise<void> {
  try {
    await putItemShared(FONTS_STORE, font)
  } catch (error) {
    if (isDbBlocked(error)) {
      console.warn('Custom font save skipped: shared DB is blocked by another tab')
      return
    }
    console.error('Failed to save custom font to IndexedDB:', error)
    throw error
  }
}

/**
 * カスタムフォントを読み込む（共有DB）
 */
export async function loadCustomFont(name: string): Promise<CustomFont | null> {
  try {
    return await getItemShared<CustomFont>(FONTS_STORE, name)
  } catch (error) {
    console.error('Failed to load custom font from IndexedDB:', error)
    return null
  }
}

/**
 * カスタムフォントを削除（共有DB）
 */
export async function deleteCustomFont(name: string): Promise<void> {
  try {
    await deleteItemShared(FONTS_STORE, name)
  } catch (error) {
    console.error('Failed to delete custom font from IndexedDB:', error)
    throw error
  }
}

/**
 * カスタム背景画像を保存（共有DB）
 *
 * saveCustomFont と同様、blocked 時は静かに失敗させて UX を守る。
 */
export async function saveCustomBackground(background: CustomBackground): Promise<void> {
  try {
    await putItemShared(BACKGROUNDS_STORE, background)
  } catch (error) {
    if (isDbBlocked(error)) {
      console.warn('Custom background save skipped: shared DB is blocked by another tab')
      return
    }
    console.error('Failed to save custom background to IndexedDB:', error)
    throw error
  }
}

/**
 * カスタム背景画像を読み込む（共有DB）
 */
export async function loadCustomBackground(name: string): Promise<CustomBackground | null> {
  try {
    return await getItemShared<CustomBackground>(BACKGROUNDS_STORE, name)
  } catch (error) {
    console.error('Failed to load custom background from IndexedDB:', error)
    return null
  }
}

/**
 * カスタム背景画像を削除（共有DB）
 */
export async function deleteCustomBackground(name: string): Promise<void> {
  try {
    await deleteItemShared(BACKGROUNDS_STORE, name)
  } catch (error) {
    console.error('Failed to delete custom background from IndexedDB:', error)
    throw error
  }
}

/**
 * Pull操作用のバックアップデータ型
 */
export interface IndexedDBBackup {
  notes: Note[]
  leaves: Leaf[]
  timestamp: number
}

/**
 * IndexedDBのデータをバックアップ（Pull操作前に使用）
 * Pull失敗時にデータを復元するため
 */
export async function createBackup(): Promise<IndexedDBBackup> {
  try {
    const db = await getCurrentDb()
    const [notes, leaves] = await Promise.all([
      getAllFromStore<Note>(db, NOTES_STORE),
      getAllFromStore<Leaf>(db, LEAVES_STORE),
    ])
    return {
      notes: notes.map((note, index) =>
        note.order === undefined ? { ...note, order: index } : note
      ),
      leaves,
      timestamp: Date.now(),
    }
  } catch (error) {
    console.error('Failed to create IndexedDB backup:', error)
    throw error
  }
}

/**
 * バックアップからIndexedDBを復元（Pull失敗時に使用）
 * オフラインリーフは別storeなので影響なし
 */
export async function restoreFromBackup(backup: IndexedDBBackup): Promise<void> {
  if (!backup.notes.length && !backup.leaves.length) {
    console.log('Backup is empty, nothing to restore')
    return
  }

  try {
    console.log(
      `Restoring from backup (${backup.notes.length} notes, ${backup.leaves.length} leaves)`
    )
    const db = await getCurrentDb()
    await replaceAllInStore<Note>(db, NOTES_STORE, backup.notes)
    await replaceAllInStore<Leaf>(db, LEAVES_STORE, backup.leaves)
  } catch (error) {
    console.error('Failed to restore from IndexedDB backup:', error)
    throw error
  }
}
