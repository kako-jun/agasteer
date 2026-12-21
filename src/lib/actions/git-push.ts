import { type Note, type Leaf, type StaleCheckResult } from '../types'
import {
  showPushToast,
  showPushCompletionToast,
  showStickyPushToast,
  clearPushToast,
  clearPushToastIfSticky,
  setPushToastCountdown,
  setPushToastAction,
} from '../ui'
// #321: 競合は全経路共通の resolveConflict（比較 → 自動マージ、できなければダイアログ）を通す
import { resolveConflict, forgetNotifiedMergeFailure } from './conflict-resolve'
// #321: 聞かずに送ってよい内容かの状態と、自動 Push の停止
import {
  isLocalIncomplete,
  getLocalCompleteness,
  takeAutoPushPauseNotice,
  markLocalPushed,
  markLocalPulled,
} from '../stores/local-completeness'
import {
  settings,
  notes,
  leaves,
  isDirty,
  metadata,
  isPulling,
  isPushing,
  isPushingBackground,
  isStale,
  lastPushTime,
  lastKnownCommitSha,
  lastPulledPushCount,
  isArchiveLoaded,
  archiveNotes,
  archiveLeaves,
  archiveMetadata,
  focusedPane,
  executeStaleCheck,
  setLastPushedSnapshot,
  refreshDirtyState,
  flushPendingSaves,
  flushAllEditors,
  getActiveEditorPane,
  tryRescueStalePush,
  waitForRehydrate,
} from '../stores'
import {
  setPushInFlightAt,
  getPushInFlightAt,
  getPersistedCacheState,
  setPersistedCacheBroken,
  setPersistedPulledOnce,
  saveNotes,
  saveLeaves,
  saveArchiveNotes,
  saveArchiveLeaves,
} from '../data'
// fetchRemotePushCount は Push 成功後の lastPulledPushCount 更新（統計表示用）で
// 直接使うため残す。衝突ダイアログ内での pushCount/SHA 表示は showConflictDialog に集約済み。
import {
  executePush,
  translateGitHubMessage,
  canSync,
  fetchRemotePushCount,
  fetchRemoteHeadSha,
} from '../api'
// #254: 添付フローの挿入フェーズ待ち（詳細は insert-phase.ts のモジュールコメント）
import { waitForPendingMediaInserts } from '../api/media/insert-phase'
import { isNoteSaveable, isLeafSaveable } from '../utils'
import { appState, appActions } from '../app-state.svelte'
import { loadArchiveCacheIntoMemory } from '../archive-cache'
import { tick } from 'svelte'
import { get } from 'svelte/store'
import { _ } from '../i18n'
// #204: Push タイムアウト定数は sync/constants.ts に集約（docs / 実装 / コメントの
// 数値発散を防ぐため）。上限は Promise.race で取る。
// #433: 着地の手順（commitTree）に入る前の読み取り（段階 5・4）は AbortController で実際に打ち切る
// （打ち切らないと、詰まった読みが後で返った時点で続きを書き込み、次の Push と並走する）。
// 着地の手順に入ったあとのタイムアウトは、従来どおり orphan として観測し、pushInFlightAt で救済する。
import {
  MERGE_MAX_AUTO_ATTEMPTS,
  PUSH_TIMEOUT_MS,
  RACE_RETRY_HEAD_READ_TIMEOUT_MS,
  RACE_RETRY_HEAD_WAIT_MS,
} from '../sync/constants'
import { getSyncTarget, type RepoKey } from '../sync/sync-target'
import { markLastKnownFromPush, markLastKnownFromPull } from '../sync/last-known-origin'
import { observeOrphanPush } from './git-orphan'
import { describeStaleCheckFailure } from './stale-check-failure'
// #317: バグレポート用診断ログ（記録専用。既存の制御フローには影響しない）
import { recordDiag } from '../diagnostics/record'
import { recordStaleExtras } from '../diagnostics/stale-extras'
// push→pull は一方向の静的 import（push↔pull の循環を避けるため pull→push は
// appActions.pushToGitHub 経由の間接呼びで維持する）。
import { pullFromGitHub, runPendingRepoSyncIfIdle } from './git-pull'

class PushTimeoutError extends Error {
  constructor() {
    super('PUSH_TIMEOUT')
    this.name = 'PushTimeoutError'
  }
}

/**
 * #238: Push 進捗コールバックの世代カウンタ。
 *
 * タイムアウトで見送った orphan Push（observeOrphanPush 参照）は裏で
 * fetch チェーンが生き続けるため、遅延した onProgress が次の Push の
 * カウントダウン表示を乱し得る（例: 新 Push が「5」の最中に orphan の
 * 「3」が届いて 5→3 に飛ぶ）。executePush を起動するたびに世代を進め、
 * 最新世代のコールバックだけをトーストに反映する。
 */
let pushProgressGeneration = 0

/**
 * #433: 同時 Push で負けた（ref 更新が 422）直後の再実行の前に、リモートの先端が負けた親から動いたことを確かめる。
 * GitHub は ref の更新直後の読みが古い値を返すことがある（#316）。古い値のまま再実行すると、また同じ親の上に
 * コミットを作って 422 になり、再実行の上限（3 回）まで空回りして赤いエラーで終わる。
 * 先端が動いて見えるまで、間を空けて読み直す（上限つき。動かなければそのまま再実行する。従来と同じ）
 */
async function waitForHeadToLeave(rejectedParent: string | undefined): Promise<void> {
  if (!rejectedParent) return
  for (const delay of RACE_RETRY_HEAD_WAIT_MS) {
    if (delay > 0) await new Promise((r) => setTimeout(r, delay))
    // 読みが無応答でも、この待ちが Push のロックを抱えたまま残らないよう、1 回ごとに打ち切る。
    // 打ち切られたら「先端はまだ動いていない」として次の待ちへ進む（全体の最大待ちは変えない）
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), RACE_RETRY_HEAD_READ_TIMEOUT_MS)
    let head: Awaited<ReturnType<typeof fetchRemoteHeadSha>>
    try {
      head = await fetchRemoteHeadSha(settings.value, controller.signal)
    } catch {
      head = { status: 'network_error' }
    } finally {
      clearTimeout(timer)
    }
    if (controller.signal.aborted) continue
    if (head.status !== 'success' || head.commitSha !== rejectedParent) {
      recordDiag('race-head-wait', { delayMs: delay, moved: head.status === 'success' })
      return
    }
  }
  recordDiag('race-head-wait', { delayMs: -1, moved: false })
}

/**
 * #321: Push 成功後、キャッシュが欠けうるという記録が残っていれば、全件（読み込み済みならアーカイブも）を
 * 保存し直して解く。repoKey は Push を始めたリポの保存キー（ストアと現在の DB は、保留中のリポ切替の
 * rehydrate まで同じリポ）
 */
async function recoverPersistedCache(repoKey: RepoKey | null): Promise<void> {
  // ここで下ろすのは cacheBroken だけ。pulledOnce は Pull の成功と、dirty でない Push の成功（下の
  // 成功時の後処理）で立つ
  if (!getPersistedCacheState(repoKey).cacheBroken) return
  try {
    await Promise.all([
      saveNotes(notes.value),
      saveLeaves(leaves.value),
      ...(isArchiveLoaded.value
        ? [saveArchiveNotes(archiveNotes.value), saveArchiveLeaves(archiveLeaves.value)]
        : []),
    ])
    setPersistedCacheBroken(repoKey, false)
  } catch (e) {
    console.error('Failed to persist cache after push:', e)
  }
}

/**
 * pushToGitHub のオプション（#235）
 */
export interface PushToGitHubOptions {
  /**
   * 誰も操作していない Push（auto-push と、その中の再実行）。次の3つを行う:
   * - stale check が check_failed（ネットワーク断・認証エラー等で判定不能）なら中止する。
   *   これは手動 Push も同じ（#360 T37）。違いは通知だけで、手動はエラーを出して人に再操作させ、
   *   auto-push は無人発火なので黙って中止し、オフライン中に 42 秒ごとのエラートースト連発になるのを防ぐ（#235）
   * - 聞かずに送ってはいけない状態（local-completeness.ts）なら中止し、一度だけ知らせる（#321）
   * - 同じ反映失敗の通知を繰り返さない（#321）
   */
  unattended?: boolean
  /** #321: 自動マージして Push をやり直した回数。内部の再実行でだけ渡す */
  autoMergeCount?: number
  /**
   * #399: pull-dirty の確認で「Push」を選んだ直後の Push から渡す内部オプション。値はそのときのリモート HEAD。
   * 入口の stale 判定が同じ HEAD で、自動マージもできないときは、同じ競合の確認（stale-push）をもう一度出さず
   * 手元を優先して送る（選択は済んでいる）。リモートがさらに進んでいたら従来どおり聞く。
   * 手動 Push・自動 Push・stale-push の「Push」では渡さない
   */
  confirmedPushRemoteSha?: string
  /** #387: 同時 Push で負けて取得し直した回数。内部の再実行でだけ渡す（上限 MERGE_MAX_AUTO_ATTEMPTS） */
  raceRetryCount?: number
  /**
   * #433: 1 回の操作の続き（同時 Push で負けた再実行と、その中の自動マージの再 Push）。内部の再実行でだけ渡す。
   * 表示中の Push のトーストを消さず、カウントダウンを 5 から出し直さない（#238 の「数字は増やさない」）。
   * 続きが Push の送信まで進まずに終わる（中止・キャンセル）ときは、ここでトーストを片付ける
   */
  continuesPush?: boolean
}

/**
 * GitHubにPush（統合版）
 * すべてのPush処理がこの1つの関数を通る
 *
 * #206: 2 段階構成
 *   1. preflight phase（同期的・UI ロック）: IME flush / 自動保存 flush / stale check /
 *      競合ダイアログ。`isPushing=true` の間だけ PaneView のガラス効果オーバーレイが出て
 *      編集不可になる。
 *   2. background phase: stale check を通過した時点で送信用 snapshot を deep copy で
 *      固定し、`isPushing=false` / `isPushingBackground=true` に切り替える。これ以降は
 *      編集可能だが、追加の Push / Pull は canSync で禁止される。
 *
 *   成功時のベースライン更新は **固定 snapshot** に対して行うため、Push 中の追記は
 *   refreshDirtyState() で再検出され dirty として残る。
 */
export async function pushToGitHub(options?: PushToGitHubOptions): Promise<void> {
  const $_ = get(_)

  // #297: rehydrateForRepo 実行中（リポ切替直列化キュー含む）なら先に完了を待つ。
  // 待たずに進むと、rehydrate が新リポの repoName/DB へ切り替える前後の中途半端な
  // store 状態（旧データのまま新 repoName、または新 DB へ切替中）を新リポへ
  // Push してしまいかねない。canSync 直後にロックを取る不変条件があるため、
  // この待機は canSync 判定より前に置く。
  await waitForRehydrate()

  // #297 nit10: paneToRefocus は waitForRehydrate() の後で取得する。rehydrate 中に
  // リポ切替でペイン（leftNote/rightNote 等）がリセットされるため、待機前に取得すると
  // 旧リポのフォーカス先を捕まえてしまい、Push 完了後の再フォーカスが的外れになる。
  const paneToRefocus = getActiveEditorPane() ?? focusedPane.value

  // 交通整理: Push不可なら何もしない（アーカイブロード中も禁止）
  if (
    !canSync(isPulling.value, isPushing.value, isPushingBackground.value).canPush ||
    appState.isArchiveLoading
  )
    return

  // #321: 欠けうる内容は無人で送らない（stale でなければ競合の確認が出ず、欠けた分が消える）。
  // #332 D: Pull で全件がそろった記録が無い（unknown）内容も送らない。旧版が作ったアーカイブの
  // キャッシュは最後に同期したコミットより古いことがあり、送るとリモートのアーカイブを巻き戻す。
  // 解除は Pull の成功か手動 Push（記録なしの確認）。clean なキャッシュは起動時の Pull で解ける
  if (options?.unattended && getLocalCompleteness() !== 'complete') {
    if (takeAutoPushPauseNotice()) {
      showPushCompletionToast(
        $_(isLocalIncomplete() ? 'toast.autoPushPaused' : 'toast.autoPushPausedUnknown'),
        'error'
      )
      recordDiag('auto-push-paused', { unknown: !isLocalIncomplete() })
    }
    return
  }

  // #321: この Push のリポ名。送信中に設定でリポを切り替えても、切替の読み込みは保留になるので、
  // 結果の記録はこのリポに行う
  const pushRepoKey = getSyncTarget(settings.value).key

  // 即座にロック取得（この後の非同期処理中にPullが開始されるのを防止）
  // 不変条件: ロック取得は canSync 直後・全 await の前に行う。
  // この前に await を挟むと、その隙に別の push/pull が canSync を通過して
  // しまう競合窓ができる（過去に flushPendingSaves をロック前に置いていた
  // ことで発生したリグレッションと同じクラスのバグ）。
  isPushing.value = true
  // #317: Push の開始（件数は整数のみ。タイトル・パス等は記録しない）
  recordDiag('push-start', {
    dirty: isDirty.value,
    auto: options?.unattended === true,
    noteCount: notes.value.length,
    leafCount: leaves.value.length,
  })

  // ====================================================================
  // Phase 1: preflight — UI ロックを保持したまま IME flush / stale check
  // ====================================================================
  // 送信用 snapshot を保持する変数。preflight 通過時に deep copy で固定する。
  let snapshot: {
    notes: Note[]
    leaves: Leaf[]
    metadata: typeof metadata.value
    archiveNotes: Note[] | undefined
    archiveLeaves: Leaf[] | undefined
    archiveMetadata: typeof archiveMetadata.value | undefined
  } | null = null
  // #235: この Push が setPushInFlightAt に設定した値（Phase 2 とorphan 観測で参照）
  let pushInFlightStamp = 0
  // #433: 続きの Push（continuesPush）で、トーストを次の Push（再帰）に引き継いだか
  let toastHandedOff = false

  try {
    // #254: メディア添付の挿入フェーズ（最適化＋enqueue の後に走る記法挿入）が
    // 進行中なら、それが store に着地するまで待つ。待たないと、添付直後の Push が
    // 挿入前の内容をスナップショットに固定して「変更なし」で no-op になり、
    // アップロード済みメディアへの参照テキストだけがリポに保存されない窓ができる
    //（次回 Pull で参照が消えるとメディアが孤児化する）。モバイルの画像最適化は
    // 数百 ms〜数秒かかるため実機で顕在化していた。上限つき（ストール時は従来挙動）。
    // flushAllEditors より前に置く: 挿入が IME composition 中に着地した場合も、
    // 後段の flush が store へ確実に反映する。
    await waitForPendingMediaInserts()
    // #186: IME composition 確定前に push が押されると、MarkdownEditor 側の
    // pendingCompositionChange が立ったまま onChange が呼ばれず、leaves.value
    // が IME 確定前の古い content のまま push されてしまう（Android で特に
    // 顕著）。全エディタに composition flush を促し、tick() で Svelte の
    // reactive 更新（dirty line 用の $effect 等）を 1 サイクル待つ。
    // ロック取得後に置くことで、待機中の競合を防ぐ。
    flushAllEditors()
    await tick()
    // 保留中の自動保存を即座に実行してからPush
    await flushPendingSaves()

    // #332 D: アーカイブを使っている端末（キャッシュが空でない）は、キャッシュをメモリに読んでから
    // 比較・送信する（通信しない）。読まずに送ると、リモートのアーカイブを残したまま home だけが
    // 変わり、未 Push のアーカイブ移動が消える。別リポのキャッシュを読みかねない状態
    // （リポ切替の保留中）では、何も送らない
    if ((await loadArchiveCacheIntoMemory()) === 'blocked') {
      console.warn('Push aborted: the archive cache does not belong to the current repository')
      if (!options?.unattended) showPushCompletionToast($_('toast.pushFailed'), 'error')
      return
    }

    // Stale編集かどうかチェック（共通関数で時刻も更新）
    // #316: 手動 Push では、ref 追従遅れの再確認が走る間（最大で総予算 40 秒）UI ロックの
    // まま待つことになるため、再確認に入った時点で進行表示（Push トースト）を出し、
    // キャンセル可能にする。キャンセルの signal は判定・再確認の全 fetch に貫通する。
    // キャンセル時は結果が check_failed になるが、ユーザーが自分で止めた操作なので
    // エラー表示はせず静かに中止する。無人の自動 Push は表示もキャンセルもしない
    const recheckAbort = options?.unattended ? null : new AbortController()
    let recheckShown = false
    let staleResult: StaleCheckResult
    try {
      staleResult = await executeStaleCheck(settings.value, lastKnownCommitSha.value, {
        ...(recheckAbort
          ? {
              signal: recheckAbort.signal,
              onLagRecheck: () => {
                recheckShown = true
                showStickyPushToast($_('loading.staleRechecking'))
                setPushToastAction({
                  label: $_('common.cancel'),
                  run: () => recheckAbort.abort(),
                })
              },
            }
          : {}),
      })
    } catch (e) {
      // #316 再レビュー: executeStaleCheck が例外を投げた経路でも、再確認トーストと
      // キャンセルボタンを残さない（正常 return 経路の片付けに寄せる）。例外は投げ直す
      if (recheckShown) {
        setPushToastAction(null)
        clearPushToast()
      }
      throw e
    }
    if (recheckAbort?.signal.aborted) {
      // ユーザーが再確認をキャンセルした。何も送らずに終わる（表示も片付ける）
      clearPushToast()
      recordDiag('push-aborted-recheck-cancelled', { auto: options?.unattended === true })
      return
    }
    if (recheckShown) {
      // 再確認の表示はここまで。以後の表示（競合ダイアログ・送信中トースト）に譲る
      setPushToastAction(null)
      clearPushToast()
    }

    // #235 / #360 T37: リモートの状態が取れない（check_failed）ときは、手動でも自動でも Push しない。
    // 送信は手元の全体でリモートを置き換えるので、判定できないまま送ると他の端末の変更を消しかねない。
    // 自動 Push は黙って中止（42 秒ごとのエラーが続かないように）、手動 Push はエラーを出して人に再操作させる
    if (staleResult.status === 'check_failed') {
      console.warn('Push aborted: stale check failed', staleResult.reason)
      recordDiag('push-aborted-check-failed', { auto: options?.unattended === true })
      if (!options?.unattended) {
        const failure = describeStaleCheckFailure(staleResult.reason, settings.value)
        showPushCompletionToast(
          translateGitHubMessage(
            failure.messageKey,
            $_,
            failure.rateLimitInfo,
            undefined,
            failure.errorCode,
            failure.httpStatus
          ),
          'error'
        )
      }
      return
    }

    // 競合の確認を出すか。リモートが進んでいる（stale）か、手動 Push で端末の内容が完全か分からない
    // （#332 B。stale でなくても、欠けた内容を確認なしで送ると手元に無いものがリモートから消える）。
    // どちらでも確認は 1 回だけで、同じ resolveConflict（自動マージ → 既存の 3 択ダイアログ）を通る
    let askConflict = false
    // 救済で stale を打ち消した場合は、確認の判定材料としては「リモートは進んでいない」扱いにする
    let conflictStale: StaleCheckResult = staleResult
    if (staleResult.status === 'stale') {
      // #317: stale 判定の値を全桁で記録。追加 API 呼び出し（HEAD 再取得・親コミット）は
      // stale 時のみ・記録専用・待たない
      recordDiag('stale-detected', {
        remoteSha: staleResult.remoteCommitSha,
        localSha: staleResult.localCommitSha,
      })
      void recordStaleExtras(settings.value, staleResult.remoteCommitSha)
      // #235: まず push-in-flight 救済を試す。タイムアウトで応答を見送った Push
      // （orphan）が実は成功していた場合、この stale は誤検出（リモート HEAD は
      // 自分が送ったコミット）なので、ダイアログを出さずに Push を続行する。
      // 救済時は lastKnownCommitSha がリモートに揃っており、executePush は
      // 最新 HEAD を parent に読み直すため安全。
      if (tryRescueStalePush(staleResult, 'Push preflight')) {
        conflictStale = { status: 'up_to_date' }
      } else {
        // リモートに新しい変更あり → 自動マージ、できなければ確認ダイアログ
        isStale.value = true
        askConflict = true
        console.log(
          `Push blocked: remote(${staleResult.remoteCommitSha}) !== local(${staleResult.localCommitSha})`
        )
      }
    }
    // #332 B/D: 無人の自動 Push は上で止めている（incomplete も unknown も complete でなければ送らない）ので、
    // ここに来る無人の Push は complete だけ。
    // 手動 Push だけが、完全でない内容を確認に回す
    if (!askConflict && !options?.unattended && getLocalCompleteness() !== 'complete') {
      askConflict = true
    }
    if (askConflict) {
      // #321: 比較 → 自動マージ（できなければダイアログ）を全経路共通の resolveConflict で
      // 行う。診断情報（ローカル/リモートのpushCount・SHA）はダイアログ側で付与される
      const attempts = { used: options?.autoMergeCount ?? 0 }
      const resolution = await resolveConflict({
        kind: 'stale-push',
        staleResult: conflictStale,
        localPushCount: metadata.value.pushCount,
        settings: settings.value,
        attempts,
        unattended: options?.unattended === true,
        presetPushForRemoteSha: options?.confirmedPushRemoteSha,
      })

      if (resolution === 'merged') {
        // マージを反映した（ベースライン・SHA はリモートに揃った）ので Push をやり直す。
        // 誰も操作していないので、無人発火かどうか（options）は引き継ぐ
        isPushing.value = false
        toastHandedOff = true
        return appActions.pushToGitHub({
          unattended: options?.unattended,
          autoMergeCount: attempts.used,
          raceRetryCount: options?.raceRetryCount,
          continuesPush: options?.continuesPush,
        })
      } else if (resolution === 'pull') {
        // Pull first: isPushingロックを解放してPull→Push
        isPushing.value = false
        await pullFromGitHub(false)
        // Pull後に再度Push（再帰呼び出し）
        // options（unattended）を引き継がないのは意図的: ダイアログを操作した時点で有人操作なので、再Pushは手動Push相当の既定値で続行する（#235）
        return appActions.pushToGitHub()
      } else if (resolution !== 'push') {
        // cancel / null（モーダル外クリック等）/ マージ反映の失敗（何も進めていない）
        return
      }
      // choice === 'push' → 続行（上書き）
    }
    // 完全な端末の up_to_date は、そのまま続行（check_failed は上で中止済み）

    // ★ #206: preflight 通過 → 送信用 snapshot を deep copy で固定する。
    // これ以降に live state（notes / leaves など）を編集しても、送信内容と
    // ベースライン更新には影響しない。構造的変更（追加・削除・並べ替え）も保護される。
    const $notes = notes.value
    const $leaves = leaves.value
    const saveableNotes = $notes.filter((n) => isNoteSaveable(n))
    const saveableLeaves = $leaves.filter((l) => isLeafSaveable(l, saveableNotes))
    // #206: deep clone で固定する。
    // Svelte 5 の $state proxy（および将来 reactive な何かが混入したケース）は
    // structuredClone が DataCloneError を投げる経路があるため、JSON 経由で
    // plain object 化する。Note / Leaf / metadata はすべてシリアライズ可能な
    // 純粋データなのでこのパターンで問題ない（setLastPushedSnapshot が同じ手法）。
    const deepClone = <T>(v: T): T => JSON.parse(JSON.stringify(v))
    snapshot = {
      notes: deepClone(saveableNotes),
      leaves: deepClone(saveableLeaves),
      metadata: deepClone(metadata.value),
      archiveNotes: isArchiveLoaded.value ? deepClone(archiveNotes.value) : undefined,
      archiveLeaves: isArchiveLoaded.value ? deepClone(archiveLeaves.value) : undefined,
      archiveMetadata: isArchiveLoaded.value ? deepClone(archiveMetadata.value) : undefined,
    }

    // Push開始を通知（#433: 1 回の操作の続きなら、表示中のトーストをそのまま使う）
    if (!options?.continuesPush) showPushToast($_('loading.pushing'))

    // Push飛行中フラグを設定（スリープによるレスポンス消失検出用）
    // #235: 値を控えておき、orphan 継続処理（observeOrphanPush）や応答後の
    // クリアが「自分の設定した値」を対象にしていることを識別できるようにする。
    // ストレージはリポごと 1 スロットのため、先行 Push が orphan のまま
    // ここで上書きされ得るが、in-page の orphan は observeOrphanPush が
    // 直接観測するので救済マーカーの喪失にはならない。
    pushInFlightStamp = Date.now()
    setPushInFlightAt(pushInFlightStamp)
    recordDiag('inflight-set', { stamp: pushInFlightStamp })

    // ★ #206: ここで preflight phase を終了し UI ロックを解除する。
    // background phase は finally の外で実行する（編集再開のため）。
    // 順序が重要: 先に isPushingBackground を true にしてから isPushing を false に
    // することで、両方 false になる瞬間（_canPush $derived が一瞬 true → 別 Push 受付）
    // のレース窓を作らない。
    isPushingBackground.value = true
    // #224: 送信中はアプリ切替/終了を避けるよう sticky トーストで促す（完了トーストで差し替わる）。
    // ロックフラグを触らず await もしないので、上の「両方 false の瞬間を作らない」順序制約には抵触しない。
    // #433: 続き（同時 Push で負けた再実行）は、カウントダウンをリセットしない（数字を 5 に戻さない。#238）
    if (options?.continuesPush) {
      showStickyPushToast($_('toast.pushInProgress'), { continuing: true })
    } else {
      showStickyPushToast($_('toast.pushInProgress'))
    }
    isPushing.value = false
    await tick()
    appActions.getEditorView(paneToRefocus)?.focusEditor?.()
  } finally {
    // preflight phase 終了時、snapshot が設定できなかった経路（cancel / pull-first / 例外）
    // では isPushing が true のまま残るので必ず false に戻す。
    // snapshot が設定できた経路では既に false に切り替え済みなので no-op。
    if (snapshot === null) {
      isPushing.value = false
      // #433: 続きの Push が送信まで進まずに終わった（キャンセル・中止）。引き継いだトーストを片付ける
      // （エラーの完了トーストを出した経路は、それが差し替え済み。sticky が残るのだけを防ぐ）
      if (options?.continuesPush && !toastHandedOff) clearPushToastIfSticky()
      await runPendingRepoSyncIfIdle()
    }
  }

  // snapshot が null（cancel / pull-first / 例外）ならここで終了
  if (snapshot === null) return

  // ====================================================================
  // Phase 2: background — UI は編集可能、送信は裏で続ける
  // ====================================================================
  // #387: 同時 Push で負けたときの再実行の指示（Phase 2 の finally でロックを解いたあとに実行する）
  let raceRetry: { raceRetryCount: number } | null = null
  try {
    // #204: Push 全体に 30 秒のタイムアウトを設ける。Promise.race の loser 側
    // （setTimeout）はタイムアウト未発火なら clearTimeout でクリーンアップする
    // （タイマーがイベントループに残らないように）。
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    let timeoutFired = false
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutId = setTimeout(() => {
        timeoutFired = true
        reject(new PushTimeoutError())
      }, PUSH_TIMEOUT_MS)
    })
    // #238: この Push の進捗だけをカウントダウンに反映する（世代ガード）。
    // 表示のリセットは showStickyPushToast（トースト再表示）側で済んでいる
    const myProgressGeneration = ++pushProgressGeneration
    // #433: 着地の手順（commitTree）に入る前なら、タイムアウトで実際に打ち切る
    const abortController = new AbortController()
    let landingStarted = false
    // #433: 診断用。最後に通知された段階（残りステージ数）。世代ガードと関係なく控える
    let lastStage: number | null = null
    // #235: race に負けても（タイムアウトしても）observeOrphanPush で
    // 結果を観測するため、executePush の Promise を単独で保持する
    const pushPromise = executePush({
      // ★ live state ではなく固定済み snapshot を渡す（#206）
      leaves: snapshot.leaves,
      notes: snapshot.notes,
      // settings.value / isFirstPriorityFetched は preflight 通過時点から
      // 変わらないことが canSync / pendingRehydrateRepo キューで保証されている
      // ため live 参照で OK。snapshot に含めても等価。
      settings: settings.value,
      isOperationsLocked: !appState.isFirstPriorityFetched,
      localMetadata: snapshot.metadata,
      // アーカイブがロード済みの場合のみアーカイブデータを渡す
      archiveLeaves: snapshot.archiveLeaves,
      archiveNotes: snapshot.archiveNotes,
      archiveMetadata: snapshot.archiveMetadata,
      isArchiveLoaded: isArchiveLoaded.value,
      // #238: 残りステージ数（5→1）を sticky トーストのカウントダウンに配線。
      // setPushToastCountdown 側に単調減少ガードがあり、加えて世代ガードで
      // orphan Push の遅延コールバックを弾く
      onProgress: (remainingStages) => {
        lastStage = remainingStages
        if (myProgressGeneration === pushProgressGeneration) {
          setPushToastCountdown(remainingStages)
        }
      },
      signal: abortController.signal,
      onLandingStart: () => {
        landingStarted = true
      },
    })
    let result
    try {
      result = await Promise.race([pushPromise, timeoutPromise])
    } catch (e) {
      if (timeoutFired || e instanceof PushTimeoutError) {
        // #433: 着地の手順に入る前なら、通信を打ち切って終わらせる。リモートは何も変わっていないので、
        // orphan にしない（あとから続きを書き込んで次の Push と並走しない）し、救済の印（pushInFlightAt）も残さない
        // （残すと、1 時間以内に別の端末が進めた先端を「自分の Push が着地した」と誤認して、その変更を上書きする）
        if (!landingStarted) {
          abortController.abort()
          console.warn('Push timed out before landing; aborted (remote unchanged)')
          showPushCompletionToast(
            translateGitHubMessage('toast.pushTimeout', $_, undefined, undefined, 'E-5101'),
            'error'
          )
          pushProgressGeneration++
          if (getPushInFlightAt() === pushInFlightStamp) {
            setPushInFlightAt(undefined)
            recordDiag('inflight-clear', { stamp: pushInFlightStamp, reason: 'aborted' })
          }
          recordDiag('push-timeout', {
            stamp: pushInFlightStamp,
            timeoutMs: PUSH_TIMEOUT_MS,
            stage: lastStage ?? -1,
            aborted: true,
          })
          // 打ち切った Push は失敗の結果で終わる（例外は executePush の中で結果に直る）。待たない
          void pushPromise.catch(() => {})
          return
        }
        // #204: タイムアウト時は isPushingBackground を finally で false に戻し
        // 別 Push / Pull のロックを解除する。pushInFlightAt は意図的に残す:
        // orphan になった executePush が裏で成功した場合、observeOrphanPush が
        // settle 時に SHA を追従させる。ページリロード等で continuation ごと
        // 消えた場合の保険として、次回 stale check の tryRescueStalePush
        // （applyStaleResult / preflight）でも救済される。
        console.warn('Push response timed out after', PUSH_TIMEOUT_MS, 'ms; releasing UI lock')
        showPushCompletionToast(
          translateGitHubMessage('toast.pushTimeout', $_, undefined, undefined, 'E-5101'),
          'error'
        )
        // #238: この Push の onProgress を無効化する。orphan の fetch チェーンは
        // 裏で生き続けるため、放置するとタイムアウトのエラートーストの下に
        // 遅延カウントダウンが描かれてしまう
        pushProgressGeneration++
        recordDiag('push-timeout', {
          stamp: pushInFlightStamp,
          timeoutMs: PUSH_TIMEOUT_MS,
          stage: lastStage ?? -1,
          aborted: false,
        })
        // #235: orphan の遅延結果（成功 → SHA 追従＋トースト / 失敗 → フラグ解除）を観測
        observeOrphanPush(pushPromise, pushInFlightStamp)
        return
      }
      // 通常の HTTP 4xx/5xx 等の reject: pushInFlightAt は確実にクリアしてから rethrow。
      // クリアしないと次回 visibility resume で pushHangRecovered=true が誤発火する（#204）。
      // #235: ここに到達するのは race がタイムアウト以外で決着した場合のみで、
      // Push は同時に 1 本しか走らず orphan 継続処理はフラグを set しない
      // （guarded clear のみ）ため、この時点のスロットは自分の値か undefined。
      // 無条件クリアで他者の救済マーカーを壊すことはない。
      setPushInFlightAt(undefined)
      recordDiag('inflight-clear', { stamp: pushInFlightStamp, reason: 'http-error' })
      recordDiag('push-failure', { stamp: pushInFlightStamp, stage: 'rejected' })
      // #224: throw で抜ける経路では完了トーストが出ないため sticky を明示的に消す
      clearPushToast()
      throw e
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId)
    }

    // #387: ref の更新が非 fast-forward で拒否された（同時 Push で他の端末が先に着地）。
    // 失敗として止めず、取得し直して stale と同じ流れ（比較 → 自動マージ → 再 Push、できなければ
    // 3 択ダイアログ）に乗せる。lastKnownCommitSha は更新しない（先着のコミットを基準に誤信しない。
    // 手元の基準は Pull 済みの X のままなので、再 Push の入口の stale 判定が先着を検出する）。
    // 応答は返っているので in-flight フラグは解除する。上限を超えたら従来の失敗として通知する
    if (result.raced === true) {
      const retried = options?.raceRetryCount ?? 0
      setPushInFlightAt(undefined)
      recordDiag('inflight-clear', { stamp: pushInFlightStamp, reason: 'response' })
      recordDiag('push-raced', { stamp: pushInFlightStamp, retried })
      if (retried < MERGE_MAX_AUTO_ATTEMPTS) {
        // #433: トーストは消さない（再実行は同じ操作の続き。消して 5 から出し直すと「消えては出る」になる）。
        // 再実行の前に、先端が負けた親から動いたのを確かめる（ref の読みの遅れで同じ親に作り直さない）
        await waitForHeadToLeave(result.parentSha)
        raceRetry = { raceRetryCount: retried + 1 }
        return
      }
      // 上限到達: 一般の失敗として扱う（データは手元に残り dirty のまま）
      result = { ...result, message: 'github.branchUpdateFailed', errorCode: 'E-1016' }
    }

    // 結果を通知（GitHub APIのメッセージキーを翻訳、変更件数を含める）
    // リーフ変更件数が0の場合はundefinedを渡し、メタデータのみの変更としてトースト表示する
    const totalLeafCount = (result.changedLeafCount ?? 0) + (result.changedArchiveLeafCount ?? 0)
    const translatedMessage = translateGitHubMessage(
      result.message,
      $_,
      result.rateLimitInfo,
      totalLeafCount > 0 ? totalLeafCount : undefined,
      result.errorCode,
      result.httpStatus
    )
    showPushCompletionToast(translatedMessage, result.variant)

    // Push飛行中フラグをクリア（レスポンスを受信できた）
    // #235: タイムアウト経路は上で return 済みなので、ここに来た時点で
    // スロットは自分の値か undefined（rethrow 経路のコメント参照）。
    setPushInFlightAt(undefined)
    recordDiag('inflight-clear', { stamp: pushInFlightStamp, reason: 'response' })

    // #317: 応答は返ったが失敗（エラーコード・HTTP ステータス・レート制限の有無のみ記録）
    if (result.variant === 'error') {
      recordDiag('push-failure', {
        stamp: pushInFlightStamp,
        stage: 'result-error',
        errorCode: result.errorCode,
        httpStatus: result.httpStatus,
        rateLimited: result.rateLimitInfo?.isRateLimited === true,
      })
    }

    // Push成功時の後処理
    if (result.variant === 'success') {
      // #321: リモートと手元が揃った。停止を解き、キャッシュの記録が残っていれば今の内容を
      // 保存し直してから解く（保存できなければ残し、次の起動で Pull し直す）
      forgetNotifiedMergeFailure()
      markLocalPushed()
      await recoverPersistedCache(pushRepoKey)

      recordDiag('push-success', {
        commitSha: result.commitSha ?? null,
        parentSha: result.parentSha ?? null,
        stamp: pushInFlightStamp,
        noChanges: result.message === 'github.noChanges',
      })
      // commit SHAはリモートHEADの外的事実なので、noChangesでも常に更新する。
      // noChangesで更新しないと、lastKnownCommitShaがドリフトして次回のstaleチェックで
      // 誤検出（pull/push選択ダイアログの誤表示）につながる。
      if (result.commitSha) {
        if (result.message === 'github.noChanges') {
          // #316: noChanges の HEAD は自分の送ったコミットとは限らない（他端末の
          // コミットかもしれない）。「Push 成功」由来にすると、その HEAD に対する
          // 遅れ救済が誤って効きうるため、リモートに揃えた記録（Pull 由来）にする
          markLastKnownFromPull(result.commitSha)
        } else {
          // #316: 由来（Push 成功）と親 SHA を保持する。次回 stale 判定の遅れ救済はこの記録があるときだけ効く
          markLastKnownFromPush(result.commitSha, result.parentSha ?? null)
        }
        lastKnownCommitSha.value = result.commitSha
        isStale.value = false
      }

      // #400: noChanges は「Push 開始時に固定した snapshot がリモートと同じ内容」という意味。
      // タイムアウトで応答を見送った Push（orphan）が実は成功していた場合や、同じ内容を送り直した場合に
      // ここへ来る。ベースライン（最後に Push した内容）が古いままだと、リモートと同じ内容なのに
      // dirty が残る。固定 snapshot でベースラインを揃え、refreshDirtyState で再計算する。
      // 渡すのは live state ではなく固定 snapshot なので、await 中の編集は吸収されず dirty として残る
      // （#206 と同じ原則）。pushCount・lastPushTime は変わっていないので触らない。
      if (result.message === 'github.noChanges') {
        setLastPushedSnapshot(
          snapshot.notes,
          snapshot.leaves,
          snapshot.archiveNotes,
          snapshot.archiveLeaves
        )
        refreshDirtyState()
      }

      // 以降は実際にPushしたときだけ行う。
      if (result.message !== 'github.noChanges') {
        // ★ #206: ベースラインは「Push 開始時に固定した snapshot」で更新する。
        // live state（notes.value 等）を渡すと、Push 中にユーザーが書いた追記が
        // ベースラインに吸収されて dirty が消える（データ損失リスク）。
        // archive 系は snapshot に含まれない（= isArchiveLoaded=false の経路）なら
        // undefined を渡し、setLastPushedSnapshot 側のガードで no-op にする。
        // live state へフォールバックすると、Phase 2 中に archive がアンロードされた
        // 場合に空配列でベースラインを上書きしてしまう（archive 全件 dirty 化リスク）。
        setLastPushedSnapshot(
          snapshot.notes,
          snapshot.leaves,
          snapshot.archiveNotes,
          snapshot.archiveLeaves
        )
        // ★ #206: clearAllChanges() ではなく refreshDirtyState() を使う。
        // 固定 snapshot との差分を再計算するので、Push 中の追記は dirty として残り、
        // Push 開始前から残っていた変更だけが clean になる。
        refreshDirtyState()
        // #332 B: Push が成功し、Push 中に内容が変わってもいない（固定 snapshot との差が無い）なら、
        // リモートは端末の内容そのもの。記録のない端末も完全扱いにする（次の手動 Push は聞かない）。
        // 変更なしで終わった場合（この分岐の外）や、Push 中に編集があった場合は立てない
        // markLocalPulled は名前こそ Pull だが、「pulledOnce を立て cacheBroken を下ろす（＝端末の内容が
        // リモートと同じで完全）」という状態の遷移そのものを使っている。Push の成功後は、リモートは
        // 端末の固定 snapshot そのものなので、同じ状態になる
        if (!isDirty.value) {
          markLocalPulled()
          setPersistedPulledOnce(pushRepoKey)
        }
        lastPushTime.value = Date.now() // 自動Push用に最終Push時刻を記録
        // Push成功後にリモートから最新のpushCountを取得して更新（統計表示用）
        const remoteResult = await fetchRemotePushCount(settings.value)
        if (remoteResult.status === 'success') {
          lastPulledPushCount.value = remoteResult.pushCount
          // #293: metadata.pushCountも最新値へ追従させる。ここを更新しないと
          // 衝突ダイアログの「ローカルpushCount」表示（git-push.ts:183）が
          // 直近pull時点のまま凍結され、実際の乖離より大きく見える誤表示になる。
          metadata.value = { ...metadata.value, pushCount: remoteResult.pushCount }
        }
      }
    }
  } finally {
    isPushingBackground.value = false
    // runPendingRepoSyncIfIdle は preflight finally でも呼ぶため、pull-first 再帰経路では
    // 計 3 回発火するが、内部 idle 判定で no-op になるため冪等。
    await runPendingRepoSyncIfIdle()
    // #387: 負けた Push の再実行。ロックを解いたあとで呼ぶ（stale 判定 → 自動マージ → Push をやり直す）。
    // 誰も操作していないので、無人発火かどうか・自動マージの回数は引き継ぐ
    if (raceRetry) {
      await appActions.pushToGitHub({
        unattended: options?.unattended,
        autoMergeCount: options?.autoMergeCount,
        raceRetryCount: raceRetry.raceRetryCount,
        continuesPush: true,
      })
    }
  }
}
