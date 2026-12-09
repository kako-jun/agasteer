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
  // 空 src は対象外。`img.src` プロパティは src 属性が空でも文書 URL に
  // 解決されてしまうため、属性の有無でも判定する（srcset 由来の
  // currentSrc がある場合はそちらを優先して生かす）
  if (!img.currentSrc && !img.getAttribute('src')) return null
  const src = img.currentSrc || img.src
  if (!src) return null
  return { src, alt: img.alt }
}
