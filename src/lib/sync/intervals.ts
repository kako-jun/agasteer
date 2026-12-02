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

/**
 * 値を「整数」にして範囲に収める。
 * - 数値でも数字の文字列でもない（空・文字・NaN・null・undefined・真偽値・オブジェクト）→ 既定値
 * - 範囲外（負・0・極端に大きい値・Infinity を含む）→ 最も近い許容値
 * - 小数 → 四捨五入してから範囲に収める
 */
function clampInterval(value: unknown, min: number, max: number, fallback: number): number {
  let n: number
  if (typeof value === 'number') {
    n = value
  } else if (typeof value === 'string' && value.trim() !== '') {
    n = Number(value)
  } else {
    return fallback
  }
  if (Number.isNaN(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

/** 自動 Push の間隔（秒）を補正する */
export function normalizeAutoPushIntervalSec(value: unknown): number {
  return clampInterval(
    value,
    AUTO_PUSH_INTERVAL_MIN_SEC,
    AUTO_PUSH_INTERVAL_MAX_SEC,
    AUTO_PUSH_INTERVAL_DEFAULT_SEC
  )
}

/** リモート確認の間隔（分）を補正する */
export function normalizeRemoteCheckIntervalMin(value: unknown): number {
  return clampInterval(
    value,
    REMOTE_CHECK_INTERVAL_MIN_MIN,
    REMOTE_CHECK_INTERVAL_MAX_MIN,
    REMOTE_CHECK_INTERVAL_DEFAULT_MIN
  )
}

/** 設定値から自動 Push の間隔（ミリ秒）。判定のたびに呼ぶので、保存した次の判定から反映される */
export function autoPushIntervalMs(settings: {
  autoPushIntervalSec?: unknown
  remoteCheckIntervalMin?: unknown
}): number {
  return normalizeAutoPushIntervalSec(settings.autoPushIntervalSec) * 1000
}

/** 設定値からリモート確認の間隔（ミリ秒） */
export function remoteCheckIntervalMs(settings: {
  autoPushIntervalSec?: unknown
  remoteCheckIntervalMin?: unknown
}): number {
  return normalizeRemoteCheckIntervalMin(settings.remoteCheckIntervalMin) * 60 * 1000
}
