/**
 * プレビュークリックの振り分け（#358）
 *
 * `PreviewView.svelte` の `handleClick` から抜き出した純粋層。
 * リンク処理（priority・外部リンク）はビュー側に残し、ここでは
 * 「画像クリック→ライトボックスで開く」判定だけを担う。
 *
 * - リンク付き画像（`a > img`）は対象外（リンク処理を優先）
 * - `currentSrc` を優先し、空のときだけ `src` にフォールバック
 *   （解決前・未ロード時は `currentSrc` が空になりうる）
 */
export interface PreviewImageClick {
  src: string
  alt: string
}

/**
 * クリック対象からライトボックス表示すべき画像を解決する。
 * 対象外（リンク内・画像なし）のとき `null`。
 */
export function resolvePreviewImageClick(target: HTMLElement): PreviewImageClick | null {
  // リンク内（a > img を含む）は既存のリンク処理を優先するため対象外
  if (target.closest('a')) return null
  const img = target.closest('img')
  if (!img) return null
  return { src: img.currentSrc || img.src, alt: img.alt }
}
