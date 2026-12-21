/**
 * 同期処理（Push / Pull / stale check）で共有する時間関連の定数。
 *
 * 同じ意味の閾値が複数モジュールに散らばると、片方だけ更新したときに
 * docs / 実装 / コメントの記述が発散しやすい。ここに一元化することで
 * 将来の調整も 1 箇所で済むようにする。
 */

/**
 * Push 全体のタイムアウト（#204 Phase A）。
 *
 * `pushToGitHub` 内で `Promise.race([executePush, timeout])` の上限。
 * これを超えるとタイムアウトと判断し、UI ロック（ガラス効果＋inert）を解除する。
 * orphan になった executePush Promise は `pushInFlightAt` 経由で次回の
 * stale check で救済される。
 */
export const PUSH_TIMEOUT_MS = 30_000

/**
 * visibility 復帰時に「Push がハング中」と判定する閾値（#204 Phase B）。
 *
 * `PUSH_TIMEOUT_MS` より長くして通常の Push 完了経路と確実に区別する。
 * Phase A の Promise.race タイムアウトでも `isPushing` が true のままに
 * なるパス（バックグラウンドで JS タイマー停止 → 復帰時に reject も発火する前 など）
 * の保険として機能する。
 */
export const PUSH_HANG_THRESHOLD_MS = 60_000

/**
 * `pushInFlightAt` フラグの有効期限。
 *
 * Push API 呼び出し中に立てた飛行中フラグが、この期間を超えても残っていたら
 * 「期限切れ」とみなして無視する。期限内の stale 判定では `applyStaleResult`
 * が「Push 成功でレスポンスだけロスト」とみなして SHA 更新で救済する。
 *
 * 1 時間: ユーザーがスマホをスリープして翌朝開く程度のユースケースをカバー。
 */
export const PUSH_IN_FLIGHT_EXPIRY_MS = 60 * 60 * 1000

/**
 * Push / Pull preflight がメディア添付の「挿入フェーズ」（画像最適化〜記法挿入の
 * ローカル処理区間）を待つ上限（#254）。
 *
 * 最適化（canvas 再エンコード）＋100MB 上限ファイルのハッシュでも通常は数秒で
 * 終わる。万一ストールしても同期を永久に塞がないための保険であり、超過時は
 * 従来挙動（挿入前の内容でスナップショット）に落ちるだけで悪化はしない。
 * preflight は isPushing のガラスオーバーレイ中なので、長くしすぎると
 * 「固まった」体験になる点にも注意。
 */
export const MEDIA_INSERT_WAIT_TIMEOUT_MS = 10_000

/**
 * 挿入フェーズを「恒久ストール」とみなして in-flight 追跡から隔離する閾値（#254）。
 *
 * `MEDIA_INSERT_WAIT_TIMEOUT_MS` の超過だけで即隔離すると、正当に遅いバッチ
 * （大量写真の連続最適化）が最初のタイムアウト以降の同期で保護されなくなる。
 * 一方、永遠に settle しないフェーズを残すと以後の全 Push/Pull が毎回
 * タイムアウトまで待たされる。そこで「開始からこの時間を超えてなお未完了」の
 * フェーズだけを、タイムアウト発生時に追跡から外す（数分規模の巨大バッチは
 * 稀なので、それ以降は従来挙動に戻る割り切り）。
 */
export const MEDIA_INSERT_PHASE_STALE_MS = 60_000

/**
 * 長時間バックグラウンド復帰直後に stale check が `check_failed` を返した場合の
 * 短期リトライ間隔（ミリ秒）。配列の各要素が「待ってから次の試行をするまでの遅延」。
 *
 * #203: スマホで久しぶりに開いた直後はネットワーク復帰タイミングの都合で
 * 1 回目の stale check が失敗することがあり、そのまま 5 分沈黙する問題を救う。
 * 常時ポーリングではなく「復帰直後だけの限定リトライ」にとどめる。
 */
export const RESUME_RETRY_BACKOFFS_MS = [2_000, 5_000] as const

/**
 * #321: 1回の同期の中で、聞かずに自動マージを試す回数の上限（比較後の変化によるやり直しと、
 * マージ反映後の再 Push がまた競合した場合の両方を数える）。超えたらダイアログに戻す。
 */
export const MERGE_MAX_AUTO_ATTEMPTS = 3

/**
 * #321: 競合時の3方向比較（共通の基準・リモートの読み出し）の時間上限。
 *
 * 比較は Push preflight（UI ロック中）とPull の確認ダイアログの前に走るため、
 * 通信が返らないままロックが解けない経路を作らない。超えたら「判定できない」として
 * 理由を表示し、従来の選択肢に戻す。
 */
export const MERGE_COMPARE_TIMEOUT_MS = 20_000

/**
 * #321: マージ反映の直前に行うリモート HEAD 確認の時間上限。超えたら何も書き換えない。
 */
export const MERGE_HEAD_CHECK_TIMEOUT_MS = 10_000

/**
 * #346: 自動 Push の間隔（編集後、操作が止まってからの無操作時間）。設定画面で変えられる。
 * 範囲・既定値の正本はここ。設定画面の表示・docs・補正関数はこの値から作る。
 * 切る（無効にする）選択肢は作らない（保存し忘れにつながるため）。
 */
export const AUTO_PUSH_INTERVAL_MIN_SEC = 15
export const AUTO_PUSH_INTERVAL_MAX_SEC = 10 * 60
export const AUTO_PUSH_INTERVAL_DEFAULT_SEC = 42
/** #348: 設定画面の「−」「＋」1 回あたりの増減幅（秒） */
export const AUTO_PUSH_INTERVAL_STEP_SEC = 1

/**
 * #346: リモート確認の間隔（確認のたびに stale 判定し、手元がクリーンなら自動 Pull）。
 * 設定画面で変えられる。範囲・既定値の正本はここ。
 */
export const REMOTE_CHECK_INTERVAL_MIN_MIN = 1
export const REMOTE_CHECK_INTERVAL_MAX_MIN = 60
export const REMOTE_CHECK_INTERVAL_DEFAULT_MIN = 5
/** #348: 設定画面の「−」「＋」1 回あたりの増減幅（分） */
export const REMOTE_CHECK_INTERVAL_STEP_MIN = 1

/**
 * #316: stale 判定で「リモートが自分の Push 成功コミットより古く見える」（ref 読み取りの
 * 追従遅れ候補）ときに、ref を再確認し続ける総予算（ミリ秒）。
 *
 * 実機（2026-12-21、Android / Chrome）では Push 成功から約 26 秒後の stale 判定でも
 * ref が親コミットを返し続けた。総予算はその実測を上回る必要があるため 40 秒
 * （実測の約 1.5 倍）とする。まず別経路（コミット取得）で Push 成功 SHA の実在と
 * 親関係を確認できれば待ちは発生しない。予算は再確認全体（コミット取得を含む）の
 * 開始から起算し、各 fetch には残り時間を上限とするタイムアウトを伝播させる。
 * この予算はここ 1 箇所だけが正本で、テストでは `checkStaleStatus` のオプションで差し替えられる。
 */
export const STALE_REF_LAG_BUDGET_MS = 40_000

/**
 * #316: 上の総予算の中で ref を読み直す間隔（ミリ秒）。読み直し 1 回は
 * REST 2 回（リポ情報・ref）なので、2 秒間隔でも予算全体で最大 20 回程度に収まる。
 */
export const STALE_REF_LAG_POLL_INTERVAL_MS = 2_000

/**
 * #316: stale チェック 1 回全体（初回 HEAD 取得＋再確認）のハング上限（ミリ秒）。
 *
 * 初回 HEAD 取得には signal が無い呼び出しもあり、応答が返らなければ実行中チェックが
 * 永遠に終わらず、結果を共有・待機する後続のチェックも無期限に待ってしまう。
 * 正当な最長経路は「初回取得（通常は数秒）＋再確認の総予算（40 秒）」なので、
 * それを上回る 60 秒で check_failed に倒して実行中スロットを空ける（PUSH_HANG_THRESHOLD_MS
 * と同じ「通常経路と区別するための保険」の流儀）。安全側に倒れるため、Push は中止、
 * 定期チェックは現状維持になる。
 */
export const STALE_CHECK_TIMEOUT_MS = 60_000

/**
 * #433: 同時 Push で負けた（ref 更新が 422）あと、再実行の前にリモートの先端を読み直す間隔（ミリ秒）。
 * 配列の各要素が「待ってから読む」までの遅延。先端が負けた親から動いて見えたら、そこで再実行に進む。
 * GitHub は ref の更新直後の読みが古い値を返すことがある（#316。数秒）。古い値のまま再実行すると同じ親で
 * 作り直して 422 を繰り返す。最後まで動かなければ、そのまま再実行する（従来と同じ）。
 * 合計の待ちは最大 3 秒（同時 Push で負けたときだけ。読み 1 回の上限は下の定数）
 */
export const RACE_RETRY_HEAD_WAIT_MS = [0, 1_000, 2_000] as const

/**
 * #433: 上の先端の読み直し 1 回あたりの上限。読みが無応答だと、Push のロック（isPushingBackground）を
 * 抱えたまま 30 秒のタイムアウトの外で待ち続けるため。打ち切られたら「動いていない」として先へ進む
 */
export const RACE_RETRY_HEAD_READ_TIMEOUT_MS = 5_000
