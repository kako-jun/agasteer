/**
 * Push/Pull のアイコンの図形の置き方（#384・設計書 §3.5）。枠はどの状態でも `viewBox="0 0 900 512"`（外寸 32×20px）。
 *
 * - GitHub と認識: 今の絵のまま（Octocat は Push で x 416〜896、Pull で x 16〜496。変換なし）
 * - GitLab と認識: Octocat の枠に tanuki（24 単位の図形）を `scale(18.25)` で置く（12a）
 * - 認識前（未入力・未認識）: 矢印を端の 200 単位に詰め（形・線の太さは同じ。平行移動だけ）、残りの 700 単位に
 *   Octocat と tanuki を縦横比を保って縮めて並べる（GitHub が先）。どちらも高さ約 266 単位（描画で約 10px）
 *
 * 数字は図形の外接の箱から決めた（Octocat の頭の輪郭は x 416〜896・y 48〜464＝中心 656, 256（Push）。
 * tanuki は 24 単位の中で x 0.06〜23.67・y 0.88〜23.23＝中心 11.86, 12.05）。箱の検算は OctocatIcons.dom.test.ts
 */

/** GitLab と認識したときの tanuki（Octocat の枠。12a） */
export const TANUKI_PUSH = 'translate(437 37) scale(18.25)'
export const TANUKI_PULL = 'translate(37 37) scale(18.25)'

/**
 * 認識前の Octocat（`scale(0.64)`）。Push は中心を x 390 へ（x 236〜544）、Pull は x 170 へ（x 16〜324）。
 * Push の Octocat の元の中心は 656、Pull は 256（どちらも y 256 のまま）
 */
export const NEUTRAL_OCTOCAT = {
  push: 'translate(-29.84 92.16) scale(0.64)',
  pull: 'translate(6.16 92.16) scale(0.64)',
} as const

/** 認識前の tanuki（`scale(11.9)`）。Push は中心を x 730 へ（x 590〜871）、Pull は x 510 へ（x 370〜651） */
export const NEUTRAL_TANUKI = {
  push: 'translate(588.9 112.6) scale(11.9)',
  pull: 'translate(368.9 112.6) scale(11.9)',
} as const
