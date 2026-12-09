/**
 * 削除実行時のライトボックス閉じ判定（#358）
 *
 * `MediaLibraryView.svelte` の `handleDeleteWithLightbox` から抜き出した純粋層。
 * revoke 済み URL の残像を出さないため、削除成功で同一 src 表示中のときだけ閉じる。
 * 削除失敗時（thumbUrls に残る）・別画像表示中・未解決サムネイルは閉じない。
 */
export function shouldCloseLightboxAfterDelete(
  /** 削除前に表示していたサムネイル URL（未解決なら undefined） */
  thumbUrlBeforeDelete: string | undefined,
  /** 削除後の controller.thumbUrls */
  thumbUrlsAfterDelete: Record<string, string>,
  /** 削除対象アセットの rawUrl */
  deletedRawUrl: string,
  lightbox: { show: boolean; src: string }
): boolean {
  return (
    thumbUrlBeforeDelete !== undefined &&
    thumbUrlsAfterDelete[deletedRawUrl] === undefined &&
    lightbox.show &&
    lightbox.src === thumbUrlBeforeDelete
  )
}
