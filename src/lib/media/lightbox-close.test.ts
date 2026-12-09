/**
 * 削除実行時のライトボックス閉じ判定（#358 レビュー s2）のテスト
 *
 * `shouldCloseLightboxAfterDelete` の条件分岐を検証する。
 * controller の副作用（revoke・assets 除外）は
 * `library-controller.dom.test.ts` が担い、ここでは純粋な判定だけを見る。
 */
import { describe, expect, it } from 'vitest'

import { shouldCloseLightboxAfterDelete } from './lightbox-close'

const RAW = 'https://example.com/media/a.png'
const THUMB = 'blob:agasteer/thumb-a'

describe('shouldCloseLightboxAfterDelete (#358 s2)', () => {
  it('削除成功・同一 src 表示中は閉じる', () => {
    expect(shouldCloseLightboxAfterDelete(THUMB, {}, RAW, { show: true, src: THUMB })).toBe(true)
  })

  it('削除失敗時（thumbUrls に残る）は閉じない', () => {
    expect(
      shouldCloseLightboxAfterDelete(THUMB, { [RAW]: THUMB }, RAW, {
        show: true,
        src: THUMB,
      })
    ).toBe(false)
  })

  it('別画像表示中は閉じない', () => {
    expect(
      shouldCloseLightboxAfterDelete(THUMB, {}, RAW, { show: true, src: 'blob:agasteer/other' })
    ).toBe(false)
  })

  it('ライトボックス非表示中は閉じない（何もしない）', () => {
    expect(shouldCloseLightboxAfterDelete(THUMB, {}, RAW, { show: false, src: '' })).toBe(false)
  })

  it('未解決サムネイル（thumbUrl なし）は閉じない', () => {
    expect(shouldCloseLightboxAfterDelete(undefined, {}, RAW, { show: true, src: THUMB })).toBe(
      false
    )
  })
})
