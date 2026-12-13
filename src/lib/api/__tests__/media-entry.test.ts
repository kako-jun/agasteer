/**
 * メディア同期層の入口 `api/media` が公開するもの（#417）
 *
 * 本体を役割ごとに `media/config.ts`・`media/upload.ts`・`media/fetch-cache.ts` へ分けても、
 * 外（`media-library.ts`・エディタ・テスト）から見える名前は分ける前と同じであることを固定する。
 * 一覧はスナップショットにせず、ここに書いて比べる（増減はこのファイルの差分としてレビューに出る）。
 */

import { describe, expect, it } from 'vitest'
// 型の再公開が消えたら、この import が型検査（svelte-check）で落ちる
import type { MediaErrorKind, MediaFetchResult, MediaUploadResult } from '../media'

/** 分ける前（origin/main の `media.ts`）と同じ、実行時に公開される名前 */
const EXPECTED_RUNTIME_EXPORTS = [
  'isMediaConfigured',
  'hasMediaToken',
  'ensureMediaRepo',
  'uploadMedia',
  'retryPendingUploads',
  'initMediaOnlineRetry',
  'fetchMedia',
  'resolveMedia',
  'MEDIA_API_TIMEOUT_MS',
  'MEDIA_IDB_TIMEOUT_MS',
  'MEDIA_PUT_TIMEOUT_BASE_MS',
  'MEDIA_PUT_MIN_BYTES_PER_SEC',
  'calcMediaPutTimeoutMs',
  'raceWithTimeout',
  'boundIdb',
  'fetchWithTimeout',
  'readJsonWithTimeout',
]

describe('メディアの入口 api/media の公開（#417）', () => {
  it('実行時に公開される名前は、分ける前と同じ 17 個', async () => {
    const entry = await import('../media')
    expect(Object.keys(entry).sort()).toEqual([...EXPECTED_RUNTIME_EXPORTS].sort())
  })

  it('キャッシュ書き込みの内部関数 cacheMedia は入口から公開しない', async () => {
    const entry = await import('../media')
    expect(Object.keys(entry)).not.toContain('cacheMedia')
  })

  it('結果の型（MediaErrorKind・MediaUploadResult・MediaFetchResult）を入口から使える', () => {
    const errorKind: MediaErrorKind = 'fetch_failed'
    const uploaded: MediaUploadResult = { ok: false, errorKind }
    const fetched: MediaFetchResult = { ok: false, errorKind, httpStatus: 404 }
    expect(uploaded.ok).toBe(false)
    expect(fetched.ok).toBe(false)
  })
})
