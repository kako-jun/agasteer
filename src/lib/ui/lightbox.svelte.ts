/**
 * 画像ライトボックスの状態（#358）
 *
 * プレビュー本文の埋め込み画像とメディアライブラリのサムネイルで共有する、
 * 原寸/拡大表示ポップアップの単一スロット。`ui.svelte.ts` の `modalState` と
 * 同じ runes ファクトリ流儀（`$state` + getter 公開）で持つ。
 *
 * `modalState`（`Modal.svelte`）とは別物にする。理由:
 * `message/type/callback` のテキストダイアログ専用形状では画像表示に合わないし、
 * 単一スロットのため削除確認ダイアログと競合しうる。overlay・Esc・背景
 * クリック・閉じるボタンの流儀だけ `Modal.svelte` を踏襲する。
 *
 * `lightboxState.value` の setter 公開も `modalState` と同型で意図どおり。
 * 通常は `openLightbox`/`closeLightbox` を使い、setter は状態リセット用に残す。
 */
export interface LightboxState {
  show: boolean
  src: string
  alt: string
}

let _lightboxState = $state<LightboxState>({
  show: false,
  src: '',
  alt: '',
})
export const lightboxState = {
  get value() {
    return _lightboxState
  },
  set value(v: LightboxState) {
    _lightboxState = v
  },
}

/**
 * ライトボックスを開く。二重 open は後勝ちで上書きする（単一スロット）。
 * 表示する実体は既に解決済みの Blob URL（フル解像度）を指すだけで、
 * 追加の fetch は発生しない。
 */
export function openLightbox(src: string, alt: string = '') {
  lightboxState.value = { show: true, src, alt }
}

/** ライトボックスを閉じる。冪等（既に閉じていても同じ閉状態になるだけ）。 */
export function closeLightbox() {
  lightboxState.value = { show: false, src: '', alt: '' }
}
