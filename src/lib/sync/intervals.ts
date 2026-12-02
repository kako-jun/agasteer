/**
 * #346: 自動 Push の間隔・リモート確認の間隔の補正と、設定値からミリ秒への変換。
 * 範囲と既定値は constants.ts が正本。2 つのキーは独立（片方がもう片方に影響しない）。
 */
import {
  AUTO_PUSH_INTERVAL_MIN_SEC,
  AUTO_PUSH_INTERVAL_MAX_SEC,
  AUTO_PUSH_INTERVAL_DEFAULT_SEC,
  REMOTE_CHECK_INTERVAL_MIN_MIN,
  REMOTE_CHECK_INTERVAL_MAX_MIN,
  REMOTE_CHECK_INTERVAL_DEFAULT_MIN,
} from './constants'

/** 数字だけの文字列（整数または小数。先頭の負符号だけ許す）。16進・指数表記・単位付きは含まない */
const NUMERIC_TEXT = /^-?\d+(\.\d+)?$/

/**
 * 値を数値として読む。読めなければ null。
 * - number: NaN だけが不正（±Infinity は範囲外の数値として扱い、最も近い許容値になる）
 * - string: NFKC で全角を半角にし（「４５」「−」「．」も読める）、前後の空白を除いたうえで、
 *   数字だけの文字列（`NUMERIC_TEXT`）に限る。空・文字・「20秒」・0x20・1e1 などは不正
 * - それ以外（null・undefined・真偽値・オブジェクト）は不正
 */
function parseNumeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isNaN(value) ? null : value
  if (typeof value !== 'string') return null
  // U+2212（数学のマイナス）は NFKC で半角ハイフンにならないので先に直す
  const text = value
    .normalize('NFKC')
    .replace(/\u2212/g, '-')
    .trim()
  if (!NUMERIC_TEXT.test(text)) return null
  return Number(text)
}

/**
 * 不正でなければ整数にして範囲に収める。
 * - 範囲外（負・0・極端に大きい値）→ 最も近い許容値
 * - 小数 → 四捨五入してから範囲に収める
 * - 不正 → fallback（保存値の破損・判定時は既定値、入力の確定時は直前の保存値）
 */
function clampInterval(value: unknown, min: number, max: number, fallback: number): number {
  const n = parseNumeric(value)
  if (n === null) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

/**
 * 自動 Push の間隔（秒）を補正する。
 * @param fallback 不正値のときに返す値。既定は既定値（保存値の破損・判定時）。
 *   入力の確定時は直前の保存値を渡す（打ち間違えで既定値に戻らないように）
 */
export function normalizeAutoPushIntervalSec(
  value: unknown,
  fallback: number = AUTO_PUSH_INTERVAL_DEFAULT_SEC
): number {
  return clampInterval(value, AUTO_PUSH_INTERVAL_MIN_SEC, AUTO_PUSH_INTERVAL_MAX_SEC, fallback)
}

/** リモート確認の間隔（分）を補正する。fallback は normalizeAutoPushIntervalSec と同じ */
export function normalizeRemoteCheckIntervalMin(
  value: unknown,
  fallback: number = REMOTE_CHECK_INTERVAL_DEFAULT_MIN
): number {
  return clampInterval(
    value,
    REMOTE_CHECK_INTERVAL_MIN_MIN,
    REMOTE_CHECK_INTERVAL_MAX_MIN,
    fallback
  )
}

/** 設定値から自動 Push の間隔（ミリ秒）。判定のたびに呼ぶので、保存した次の判定から反映される */
export function autoPushIntervalMs(settings: { autoPushIntervalSec?: unknown }): number {
  return normalizeAutoPushIntervalSec(settings.autoPushIntervalSec) * 1000
}

/** 設定値からリモート確認の間隔（ミリ秒） */
export function remoteCheckIntervalMs(settings: { remoteCheckIntervalMin?: unknown }): number {
  return normalizeRemoteCheckIntervalMin(settings.remoteCheckIntervalMin) * 60 * 1000
}
