/**
 * Pull で使う metadata.json の取得（副作用層・#326）
 *
 * tree に metadata.json があるのに読めない場合は、失敗として呼び出し元へ返す。
 * 既定値で続行すると、ID の再発行・バッジの消失・順序と updatedAt の書き換わりが起き、
 * 次の Push でリモートに反映されるため。
 */

import type { Metadata } from '../../types'
import { decodeBase64ToString } from './encoding'
import { normalizePulledMetadata } from './metadata'
import { parseRateLimitResponse, type RateLimitInfo } from './rate-limit'

export type PulledMetadataResult =
  | { status: 'ok'; metadata: Metadata }
  | { status: 'rateLimited'; rateLimitInfo: RateLimitInfo; httpStatus: number }
  | { status: 'httpError'; httpStatus: number }
  /** 通信例外、または内容が metadata.json として読めない */
  | { status: 'unreadable' }

export async function fetchPulledMetadata(
  blobUrl: string,
  headers: Record<string, string>
): Promise<PulledMetadataResult> {
  try {
    const res = await fetch(blobUrl, { headers })
    const rateLimitInfo = parseRateLimitResponse(res)
    if (rateLimitInfo.isRateLimited) {
      return { status: 'rateLimited', rateLimitInfo, httpStatus: res.status }
    }
    if (!res.ok) return { status: 'httpError', httpStatus: res.status }
    const blobData = await res.json()
    const parsed: unknown = JSON.parse(decodeBase64ToString(blobData.content))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { status: 'unreadable' }
    }
    return { status: 'ok', metadata: normalizePulledMetadata(parsed) }
  } catch (e) {
    console.warn('Failed to read metadata.json:', e)
    return { status: 'unreadable' }
  }
}
