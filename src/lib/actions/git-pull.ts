import { type Leaf, type StaleCheckResult, buildBlobShaCache } from '../types'
import type { PullOptions } from '../api'
import { showPullToast } from '../ui'
// #321: 競合は全経路共通の resolveConflict（比較 → 自動マージ、できなければダイアログ）を通す
import { resolveConflict, forgetNotifiedMergeFailure } from './conflict-resolve'
import {
  isLocalIncomplete,
  getLocalCompleteness,
  setLocalCacheBroken,
  markLocalPulled,
} from '../stores/local-completeness'
import {
  settings,
  notes,
  leaves,
  metadata,
  isDirty,
  isPulling,
  isPushing,
  isPushingBackground,
  isStale,
  lastKnownCommitSha,
  lastPulledPushCount,
  archiveNotes,
  archiveLeaves,
  archiveMetadata,
  archiveLeafStatsStore,
  isArchiveLoaded,
  leftNote,
  leftLeaf,
  rightNote,
  rightLeaf,
  getPersistedDirtyFlag,
  executeStaleCheck,
  setLastPushedSnapshot,
  addLeafToBaseline,
  addNotesToBaseline,
  refreshDirtyState,
  leafStatsStore,
  pullProgressStore,
  rehydrateForRepo,
  waitForRehydrate,
  flushAllEditors,
  flushPendingSaves,
  discardPendingCacheSaves,
} from '../stores'
import {
  clearAllData,
  createBackup,
  restoreFromBackup,
  saveNotes,
  saveLeaves,
  saveArchiveNotes,
  saveArchiveLeaves,
  getPersistedCacheState,
  setPersistedCacheBroken,
  setPersistedPulledOnce,
} from '../data'
import { executePull, translateGitHubMessage, canSync } from '../api'
// #254: 添付フローの挿入フェーズ待ち（詳細は insert-phase.ts のモジュールコメント）
import { waitForPendingMediaInserts } from '../api/media/insert-phase'
import { appState, appActions } from '../app-state.svelte'
import { readArchiveCache, hasArchiveCacheContent } from '../archive-cache'
import * as nav from '../navigation'
import { tick } from 'svelte'
import { get } from 'svelte/store'
import { _ } from '../i18n'
import { recordDiag } from '../diagnostics/record'
import { runPendingRepoSyncIfIdle as runPendingRepoSyncIfIdleShared } from '../sync/repo-sync-queue'
import { getSyncTarget, isSyncConfigured } from '../sync/sync-target'
import { markLastKnownFromPull } from '../sync/last-known-origin'

export async function runPendingRepoSyncIfIdle(): Promise<void> {
  // #297 should2: rehydrateForRepo 実行中なら先に完了を待ってからアイドル判定する。
  // 待たずに isPulling/isPushing/isArchiveLoading を読むと、待機中に Push/AL が
  // ロックを取った場合でもここでは「アイドル」と誤判定して pendingRepoSync を
  // クリアしてしまい、その直後 pullFromGitHub 側の waitForRehydrate() 待機中に
  // ロックが奪われて canSync で黙って return する — キューにも積まれず Pull が消える。
  await waitForRehydrate()

  const hasValidConfig = isSyncConfigured(settings.value)
  await runPendingRepoSyncIfIdleShared(
    {
      isPulling: isPulling.value,
      // #206: 背景 Push 中も busy として扱う
      isPushing: isPushing.value || isPushingBackground.value,
      isArchiveLoading: appState.isArchiveLoading,
    },
    hasValidConfig,
    appState.pendingRepoSync,
    () => {
      appState.pendingRepoSync = false
    },
    async () => {
      // 同期中にリポ切替された場合、予約pull開始前に新リポへ rehydrate する
      // （旧 DB に新リポの pull 結果が書かれるのを防ぐ）
      const pendingRehydrate = appState.pendingRehydrateRepo
      if (pendingRehydrate) {
        appState.pendingRehydrateRepo = null
        try {
          await rehydrateForRepo(pendingRehydrate)
        } catch (error) {
          console.error('Failed to rehydrate stores before queued pull:', error)
        }
      }
      await pullFromGitHub(false)
    }
  )
}

/**
 * Pull処理の統合関数
 *
 * @param isInitialStartup - 起動時の初回 Pull か
 * @param onCancel - Pull キャンセル時のフォールバック処理
 * @param precomputedStale - 呼び出し元で既に実行した stale check の結果。
 *   指定した場合は内部で再取得せずそれを使う（#158: app-state の起動時
 *   スキップ判定で先行実行した結果を流用し、GitHub Refs API の二重呼び出しを避ける）。
 *   **注意**: 鮮度は検証しない。**この関数呼び出しの直前**に取得した結果だけを渡すこと。
 *   古い結果を渡すと、その間にリモートが進んでいても up_to_date と判定してしまう。
 */
export async function pullFromGitHub(
  isInitialStartup = false,
  onCancel?: () => void | Promise<void>,
  precomputedStale?: StaleCheckResult
): Promise<void> {
  const $_ = get(_)

  // #297: rehydrateForRepo 実行中（リポ切替直列化キュー含む）なら先に完了を待つ。
  // 待たずに進むと、rehydrate が新リポの DB/store 切替を終える前に Pull が
  // 走り出し、旧リポ DB に新リポの Pull 結果を書き込んでしまう。
  await waitForRehydrate()

  // 交通整理: Pull/Push中またはアーカイブロード中は不可
  if (
    !canSync(isPulling.value, isPushing.value, isPushingBackground.value).canPull ||
    appState.isArchiveLoading
  )
    return

  // 即座にロック取得（この後の非同期処理中にPushが開始されるのを防止）
  isPulling.value = true
  // #314 S1: キャンセル/push-first 分岐は onCancel/pushToGitHub を待つ前に
  // isPulling を早期解放する（M1: デッドロック回避）。その解放後、別の Pull が
  // このロックを取ることがあるため、末尾の finally は「自分がまだロックを
  // 持っている場合だけ」解放する。無条件に false へ戻すと、その間に他の Pull が
  // 取ったロックを消してしまう窓ができる。
  let lockReleased = false
  // #147 綻び2: この Pull がリポ切替起因かを、直後にフラグが落ちる前に控える。
  // repoChangePending は handleSettingsChange の repo 切替検知でのみ true になり、
  // 通常 pull（F5・同期・deep-link 復元・起動時）では false のため、この控えは
  // 「リポ切替による pull かどうか」を安全に表す（下のスクロール残骸リセット判定に使う）。
  // queue 経由の切替（同期ビジー中に切替 → 予約 pull）でも印は引き回される:
  // handleCloseSettings は pendingRepoSync=true のとき repoChangePending を落とさず
  // 予約 pull の入口（ここ）まで残す。よって repoChangePending 単体で false 化される
  // ことはなく（direct pull は入口で消費、queue pull は入口まで保持）、両経路で発火する。
  const isRepoSwitchPull = appState.repoChangePending
  // pull開始と同時に「pull予約あり」バッジを落とす（進捗%に交代）
  appState.repoChangePending = false
  try {
    // #254: Push 側と同じ理由の待ち。挿入フェーズ着地前に Pull が走ると、
    // isDirty が挿入前の状態で評価されて dirty 警告を素通りし、Pull の
    // クリア＆再取得で挿入テキストが消える（メディア参照の喪失＝孤児化）。
    await waitForPendingMediaInserts()
    // #254: 挿入が IME composition 中に着地した場合、エディタの updateListener は
    // onChange を保留する（#186 と同じ機構）ため、store（leaves.value / isDirty）は
    // 挿入前のまま。Push 側と同様に flush + tick してから下の isDirty 判定に進まないと、
    // dirty 警告を素通りして Pull の上書きで挿入テキストが消える。
    flushAllEditors()
    await tick()
    // Staleチェックを先に行う。
    // リモートに変更がない（= 実際のPullが走らない）場合にまで
    // 「未保存の変更があります。Pullすると上書きされます」系の警告を出すと、
    // インポート直後（ローカルはリモートと同一commitのまま、配下データだけ増えた
    // 状態）の設定クローズなど「ローカル先行」状態でも誤った stale 警告
    // が出てしまうため（#152）。
    const staleResult =
      precomputedStale ?? (await executeStaleCheck(settings.value, lastKnownCommitSha.value))

    // リモートに変更なし & Pull完了済み → 実Pullは走らないので dirty 警告も不要。
    // ただし端末の内容が完全でない（欠けうる・記録なし）ときは取り直す。取り直さないと、
    // 手動 Push の確認で「Pull を先に」を選んでも、欠けた内容のまま変わらない（#332 B）
    if (
      staleResult.status === 'up_to_date' &&
      appState.isPullCompleted &&
      getLocalCompleteness() === 'complete'
    ) {
      showPullToast($_('github.noRemoteChanges'), 'success')
      return
    }

    // 未保存の変更がある場合は確認（PWA強制終了後の再起動も考慮）
    // ここから先は実際にPullが走る可能性があるパスのみ
    if (isDirty.value || getPersistedDirtyFlag()) {
      // #321: 起動時（startup-dirty）も通常時（pull-dirty）も、全経路共通の resolveConflict
      // （3方向比較 → 自動マージ、できなければダイアログ）を通す。起動時のダイアログは
      // push first を出さない（まだ Pull していないため disablePush）。起動時のローカルは、呼び出し側
      // （initApp）が dirty なキャッシュを先にストアへ読み込んでから Pull を始めている。
      // staleResult は precomputedStale 経由で「やや古い」値が来る可能性があるが、比較の
      // 反映直前にリモート HEAD を確かめ直すので、古ければ反映せずやり直しになる。
      // #399: ダイアログで実際に見せたリモート HEAD（比較のやり直しの後の最新値）を受け取る
      const shown: { value?: string } = {}
      const resolution = await resolveConflict({
        shownRemoteSha: shown,
        kind: isInitialStartup ? 'startup-dirty' : 'pull-dirty',
        staleResult,
        localPushCount: metadata.value.pushCount,
        settings: settings.value,
        disablePush: isInitialStartup,
      })

      if (resolution === 'merged') {
        // マージを反映した: リモートの内容を取り込み終えたので、通常の Pull 成功と同じく
        // 完了扱いにする。ローカル側の変更はリモートに対する未 Push の変更として dirty のまま
        // 残る（Push / auto-push で送られる）。通常時の pull-dirty も起動時の startup-dirty も
        // 同じ扱いで、どちらも Push はしない。
        appState.isPullCompleted = true
        appState.isFirstPriorityFetched = true
        // 画面の復元は1か所に寄せる: 開いていたノート/リーフの差し替えと、それが消えたときの
        // URL からの復元は applyConflictMerge が全経路で行う。起動時だけは先読み込みで URL 復元を
        // 省いている（ペインが空のまま）ので、ここで復元する。await しない（復元はこの Pull の
        // 終了を待つため）
        if (isInitialStartup) {
          void Promise.resolve()
            .then(() => appActions.restoreStateFromUrl())
            .catch((e) => console.error('restoreStateFromUrl failed:', e))
        }
        return
      }
      if (resolution === 'push') {
        // Push first: isPullingロックを解放してPush→Pull
        isPulling.value = false
        lockReleased = true
        // #399: 「Push」はここで選び済み。Push 本体の入口で同じ競合をもう一度聞かない
        await appActions.pushToGitHub({
          confirmedPushRemoteSha: shown.value,
        })
        // Push後に再度Pull（再帰呼び出し）
        return pullFromGitHub(false, onCancel)
      }
      if (resolution !== 'pull') {
        // cancel / null（モーダル外クリック等）/ マージ反映の失敗（何も進めていない）。
        // #314 M1: この分岐は Pull を行わないと確定している。onCancel（起動時
        // キャンセル）は restoreStateFromUrl を await しうるが、そちらのアーカイブ待機
        // （waitForSyncIdle）は isPulling が false になるのを待つ。ここで isPulling を
        // 落とさずに `await onCancel?.()` すると、この finally（関数末尾）が isPulling を
        // 落とすのは onCancel の完了後、onCancel は isPulling が落ちるのを待つ、という
        // 相互待機になりデッドロックする。待たれる側を先に解放してから待つ側を呼ぶ。
        isPulling.value = false
        lockReleased = true
        await onCancel?.()
        return
      }
      // resolution === 'pull' → 続行（上書き）
    }

    switch (staleResult.status) {
      case 'up_to_date':
        // リモートに変更なし（初回Pull前のみここに到達。実Pull処理を続行して初期化）
        break

      case 'stale':
        // リモートに変更あり → Pull実行
        console.log(
          `Pull needed: remote(${staleResult.remoteCommitSha}) !== local(${staleResult.localCommitSha})`
        )
        break

      case 'check_failed':
        // チェック失敗 → Pull実行（サーバー側でエラー表示される）
        console.warn('Stale check failed, proceeding with pull:', staleResult.reason)
        break
    }

    // #332 D: アーカイブを使っている端末（メモリにロード済み、またはキャッシュが空でない）は、
    // アーカイブも Home と同じコミットの tree から読み直す。アーカイブのキャッシュは常に
    // 「最後に同期したコミットの内容 ＋ 未 Push の編集」なので、Pull 成功のたびに新しいコミットへ
    // 揃える。使っていない端末は読まない（取得量は従来と同じ）
    const archiveInMemory = isArchiveLoaded.value
    const archiveCache = archiveInMemory ? null : await readArchiveCache()
    if (!archiveInMemory && archiveCache === null) {
      // リポ切替が保留される間などで、開いている DB が設定のリポのものでない（別リポのキャッシュを
      // 見ない）。何も変えずに Pull を取りやめる
      showPullToast($_('toast.pullBlockedRepoSwitch'), 'error')
      return
    }
    const archiveInUse = archiveInMemory || (!!archiveCache && hasArchiveCacheContent(archiveCache))
    const archiveCurrentLeaves = archiveInMemory
      ? archiveLeaves.value
      : (archiveCache?.leaves ?? [])
    const archiveCurrentNotes = archiveInMemory ? archiveNotes.value : (archiveCache?.notes ?? [])

    // Pull開始準備
    appState.isLoadingUI = true
    appState.isFirstPriorityFetched = false
    appState.isPullCompleted = false

    // #317: Pull の開始（dirty 警告を通過して実際に取得を始める地点）
    recordDiag('pull-start', {
      initialStartup: isInitialStartup,
      dirty: isDirty.value,
      repoSwitch: isRepoSwitchPull,
      staleStatus: staleResult.status,
    })

    // Pull開始を通知
    showPullToast($_('toast.pullStart'))

    // Pull失敗時のデータ保護: 既存データをバックアップ
    // #332 E: バックアップは IndexedDB を読むので、保留中の保存（直前の編集）を先に書く
    await flushPendingSaves()
    const backup = await createBackup()
    const hasBackupData = backup.notes.length > 0 || backup.leaves.length > 0
    if (hasBackupData) {
      console.log(
        `Created backup before Pull (${backup.notes.length} notes, ${backup.leaves.length} leaves)`
      )
    }

    // blob SHAキャッシュ用: クリア前にバックアップのリーフからSHA→Leafのマップを構築
    // dirtyな状態ではキャッシュを使わない（編集後contentがリモート由来として扱われるのを防止）
    const cachedLeafMap = isDirty.value ? new Map<string, Leaf>() : buildBlobShaCache(backup.leaves)

    // #321: ここから取得が終わるまで手元は欠けうる。このタブの状態と、アプリが終了しても次の起動で
    // 区別できる永続の記録を、消す前に残す
    const pullRepoKey = getSyncTarget(settings.value).key
    // 失敗してキャッシュを書き戻すときの値。永続の記録かこのタブのどちらかが欠けうるなら、欠けうる
    const brokenBefore = getPersistedCacheState(pullRepoKey).cacheBroken || isLocalIncomplete()
    setPersistedCacheBroken(pullRepoKey, true)
    setLocalCacheBroken(true)

    // #394: リモートの metadata.json が壊れていたときに、ID・order・バッジを引き継ぐための手元の構造。
    // ストアを空にする前に、手元のノート・リーフを控える（metadata の組み立ては Pull の側で、壊れていたときだけ行う）。
    // 手元が空（初回 Pull）なら空の metadata になり、従来どおり初期値になる
    const localHome = { notes: notes.value, leaves: leaves.value, metadata: metadata.value }
    const localArchive = { notes: archiveCurrentNotes, leaves: archiveCurrentLeaves }

    // 重要: GitHubが唯一の真実の情報源（Single Source of Truth）
    await clearAllData()
    notes.value = []
    leaves.value = []
    // #332 E: ストアを空にしたので、残った保留（保存失敗の再試行を含む）は取り下げる。
    // 後で発火すると、空のストアでキャッシュを全置換する。
    // 失敗経路の取り下げと同じ効果なので、失敗する Pull では冗長。成功経路（取得中に編集された
    // 保留をそのままにしない）の読み手のために、ここにも置いている
    appState.loadingLeafIds = new Set()
    appActions.resetLeafStats()
    leftNote.value = null
    leftLeaf.value = null
    rightNote.value = null
    rightLeaf.value = null

    // アーカイブの blob SHA キャッシュ（dirty でなければ、キャッシュ済みリーフの本文を再利用する）
    const archiveCachedLeafMap = isDirty.value
      ? new Map<string, Leaf>()
      : buildBlobShaCache(archiveCurrentLeaves)

    const options: PullOptions = {
      cachedLeaves: cachedLeafMap.size > 0 ? cachedLeafMap : undefined,
      local: localHome,
      archive: archiveInUse
        ? {
            cachedLeaves: archiveCachedLeafMap.size > 0 ? archiveCachedLeafMap : undefined,
            local: localArchive,
          }
        : undefined,
      // ノート構造確定時
      onStructure: (notesFromGitHub, metadataFromGitHub, leafSkeletons) => {
        notes.value = notesFromGitHub
        metadata.value = metadataFromGitHub
        addNotesToBaseline(notesFromGitHub)

        appState.leafSkeletonMap = new Map(leafSkeletons.map((s) => [s.id, s]))
        appState.loadingLeafIds = new Set(leafSkeletons.map((s) => s.id))

        pullProgressStore.start(leafSkeletons.length)

        return nav.getPriorityFromUrl(notesFromGitHub)
      },

      // 各リーフ取得完了時
      onLeaf: (leaf) => {
        leaves.value = [...leaves.value, leaf]
        leafStatsStore.addLeaf(leaf.id, leaf.content)
        addLeafToBaseline(leaf)
        const currentLoadingIds = appState.loadingLeafIds
        currentLoadingIds.delete(leaf.id)
        appState.loadingLeafIds = new Set(currentLoadingIds)
        pullProgressStore.increment()
      },

      // 第1優先リーフ取得完了時
      onPriorityComplete: () => {
        appState.isFirstPriorityFetched = true
        appState.isLoadingUI = false

        // #314 Q1: 以前は isInitialStartup のときだけ isRestoringFromUrl を
        // true→false に手動トグルしていたが、この呼び出しは未 await（下記参照）。
        // restoreStateFromUrl がアーカイブ待機（M4a）に入ると、その続きが実行される
        // 前に false へ戻してしまい、待機後の pane 解決が isRestoringFromUrl による
        // updateUrlFromState の抑制をすり抜けて history.pushState を1つ余分に積む
        // 窓があった。restoreStateFromUrl 自身が世代カウンタ（M4b）でフラグの生死を
        // 最後（待機を含む）まで管理するため、isInitialStartup を特別扱いする理由は
        // ない（非初回パスと同じ形に揃える）。
        // onPriorityComplete は型上 `() => void` で、executePull はこの戻り値を
        // await しない。restoreStateFromUrl 内の待機（isPulling 等が false になる
        // のを待つ）は、この Pull 自身の isPulling=false（finally）をブロックしない。
        // #314 S-6: この呼び出しは await されないため、restoreStateFromUrl が
        // 例外を投げる経路（M-1: 例えば IndexedDB reject）では未処理の Promise
        // rejection になる。ここで明示的に catch してログに落とす。
        void appActions
          .restoreStateFromUrl()
          .catch((e) => console.error('restoreStateFromUrl failed:', e))
      },
    }

    const result = await executePull(settings.value, options)
    // #317: Pull の結果（件数・エラーコード・HTTP ステータスのみ）
    recordDiag('pull-result', {
      success: result.success,
      incomplete: result.message === 'github.pullIncomplete',
      errorCode: result.errorCode,
      httpStatus: result.httpStatus,
      rateLimited: result.rateLimitInfo?.isRateLimited === true,
      ...(result.metadataRepaired ? { metadataRepaired: true } : {}),
      noteCount: result.notes?.length ?? 0,
      leafCount: result.leaves?.length ?? 0,
      staleStatus: staleResult.status,
    })

    if (result.success) {
      // #321: 手元は全件そろった（下の保存が失敗しても、メモリは完全）
      markLocalPulled()
      setPersistedPulledOnce(pullRepoKey)
      forgetNotifiedMergeFailure()
      appState.isPullCompleted = true
      appState.selectedIndexLeft = 0
      appState.selectedIndexRight = 0

      // #147 綻び2: リポ切替起因の Pull のときだけ、旧リポの一覧で残った
      // スクロール位置をリセットする。home→home では HomeView が remount されず
      // .main-pane の scrollTop が残るため。selectedIndex=0 は全 pull 成功で走るが、
      // scroll リセットは切替時に限定する（通常 pull で発火すると deep-link 復元時に
      // スクロールが飛ぶデグレになる）。.main-pane の参照は app-state.svelte.ts の
      // PWA 復帰レイアウト修復と同じ .left-column/.right-column 配下セレクタに合わせる。
      if (isRepoSwitchPull) {
        await tick()
        document
          .querySelectorAll('.left-column .main-pane, .right-column .main-pane')
          .forEach((el) => {
            ;(el as HTMLElement).scrollTop = 0
          })
      }

      const currentLeaves = leaves.value
      const currentLeafMap = new Map(currentLeaves.map((l) => [l.id, l]))
      const sortedLeaves = result.leaves
        .sort((a, b) => a.order - b.order)
        .map((leaf) => {
          const currentLeaf = currentLeafMap.get(leaf.id)
          if (currentLeaf && currentLeaf.content !== leaf.content) {
            // Pull中に編集されたリーフ: contentは編集後を採用し、blobShaはクリア
            // blobShaを残すと次回Pullでキャッシュヒットし、リモートの内容が取得されない
            return { ...leaf, content: currentLeaf.content, blobSha: undefined }
          }
          return leaf
        })
      leaves.value = sortedLeaves
      appActions.rebuildLeafStats(sortedLeaves, result.notes)

      // #332 D: メモリにロード済みのアーカイブは、同じコミットから読み直した内容に差し替える
      // （キャッシュだけのアーカイブはメモリに載せず、下の保存でキャッシュを新しいコミットに揃える）
      if (result.archive && isArchiveLoaded.value) {
        archiveNotes.value = result.archive.notes
        archiveLeaves.value = result.archive.leaves
        archiveMetadata.value = result.archive.metadata
        archiveLeafStatsStore.rebuild(result.archive.leaves, result.archive.notes)
      }

      if (result.commitSha) {
        // #316: 由来は Pull（Push 成功ではないので遅れ救済の対象にしない）
        markLastKnownFromPull(result.commitSha)
        lastKnownCommitSha.value = result.commitSha
      }
      lastPulledPushCount.value = result.metadata.pushCount

      setLastPushedSnapshot(result.notes, result.leaves, archiveNotes.value, archiveLeaves.value)

      // #207: Pull 成功パスでも save を await する。await しないと、Pull 直後にタブが
      // 閉じる / リロードされる経路で次回 createBackup() が空 IndexedDB を読み、
      // blobSha キャッシュが効かなくなる（pullIncomplete 経路と同じクラスの事故）。
      // 一方が失敗しても他方は続行できるように Promise.allSettled で握る。
      const [notesResult, leavesResult, ...archiveResults] = await Promise.allSettled([
        saveNotes(result.notes),
        saveLeaves(sortedLeaves),
        // #321: アーカイブも保存し直す（以前の保存の失敗が残ったまま記録を解かない）。
        // #332 D: 保存するのは同じコミットから読み直した内容
        ...(result.archive
          ? [saveArchiveNotes(result.archive.notes), saveArchiveLeaves(result.archive.leaves)]
          : []),
      ])
      if (notesResult.status === 'rejected') {
        console.error('Failed to persist notes:', notesResult.reason)
      }
      if (leavesResult.status === 'rejected') {
        console.error('Failed to persist leaves:', leavesResult.reason)
      }
      if (
        notesResult.status === 'fulfilled' &&
        leavesResult.status === 'fulfilled' &&
        archiveResults.every((r) => r.status === 'fulfilled')
      ) {
        setPersistedCacheBroken(pullRepoKey, false)
      }

      await tick()
      refreshDirtyState()
      isStale.value = false
    } else {
      appState.isPullCompleted = false
      // #332 E: 失敗した時点で、ストアは部分的なので編集をロックする（非初回はバックアップを
      // 戻せたときだけ下で解除する）。Pull 中の編集で残った保留保存は取り下げる。後で発火すると、
      // 下で空にしたストアや部分的なストアが、書き戻したキャッシュを全置換する
      appState.isFirstPriorityFetched = false
      discardPendingCacheSaves('home')
      if (result.message === 'github.pullIncomplete') {
        console.error('Pull incomplete: some leaves failed to fetch. UI remains locked.')

        // 途中まで取得したリーフをIndexedDBに保存（次回Pullのblobキャッシュ用）
        // これにより数回のPullで全リーフが揃い、最終的にPullが成功する
        // #207: await して完了を待ってからこのPullサイクルを閉じる。
        //   await しないと、次回 Pull の createBackup() が空のIndexedDBを読んでしまい、
        //   blobSha キャッシュが効かず毎回ゼロから再取得する事故が起きる。
        const partialLeaves = leaves.value
        const partialNotes = notes.value
        if (partialLeaves.length > 0 || partialNotes.length > 0) {
          if (partialLeaves.length > 0) {
            console.log(
              `Saving ${partialLeaves.length} partial leaves to IndexedDB for next pull cache`
            )
          }
          try {
            await Promise.all([
              partialLeaves.length > 0 ? saveLeaves(partialLeaves) : Promise.resolve(),
              partialNotes.length > 0 ? saveNotes(partialNotes) : Promise.resolve(),
            ])
          } catch (err) {
            console.error('Failed to persist partial pull cache:', err)
            // 救済できなくても続行。次回 Pull で再試行される。
          }
        }

        // メモリ上はクリア（UIはガラス状を維持）
        notes.value = []
        leaves.value = []
        // ベースラインもリセット（onLeafで追加された部分リーフが残らないように）
        setLastPushedSnapshot([], [], archiveNotes.value, archiveLeaves.value)
      } else if (hasBackupData && !isInitialStartup) {
        // 非初回Pull失敗: 直前の同期済みデータにリストアする（作業中の状態を保護）
        console.log('Pull failed, restoring from backup...')
        try {
          await restoreFromBackup(backup)
          // 手元もバックアップ（＝Pull 前のキャッシュ）に戻す。pulledOnce は変えない
          setPersistedCacheBroken(pullRepoKey, brokenBefore)
          setLocalCacheBroken(brokenBefore)
          notes.value = backup.notes
          leaves.value = backup.leaves
          appActions.rebuildLeafStats(backup.leaves, backup.notes)
          // #314 S-6: 同上（await しないため、例外経路は明示的に catch する）。
          void appActions
            .restoreStateFromUrl()
            .catch((e) => console.error('restoreStateFromUrl failed:', e))
          appState.isFirstPriorityFetched = true
        } catch (restoreError) {
          console.error('Failed to restore from backup:', restoreError)
        }
      } else if (hasBackupData && isInitialStartup) {
        // 初回Pull失敗: メモリにはリストアしない（UIはガラス状を維持）が、
        // IndexedDBにはバックアップを書き戻す（次回PullのblobSHAキャッシュを保全）。
        // #321: メモリは取得できた分のままで、編集があれば自動保存が IndexedDB を部分的な内容で
        // 上書きするので、「欠けうる」の状態と記録は戻さない（次に Pull が成功するまで）
        console.log(
          `Initial pull failed, restoring IndexedDB for cache (${backup.notes.length} notes, ${backup.leaves.length} leaves, UI remains locked)`
        )
        try {
          await restoreFromBackup(backup)
        } catch (err) {
          console.error('Failed to restore IndexedDB for cache:', err)
        }
      }
      // Offlineリーフのみ操作可能。オンライン復帰で自動リトライする。
    }

    const translatedMessage = translateGitHubMessage(
      result.message,
      $_,
      result.rateLimitInfo,
      undefined,
      result.errorCode,
      result.httpStatus
    )
    if (result.success && result.metadataRepaired) {
      // #394: リモートの metadata.json が壊れていた。構造は手元のものを残して成功にしたことを、
      // 成功トーストの代わりに警告で知らせる（ダイアログで止めると復旧の道が閉じる）
      showPullToast($_('github.pullMetadataRepaired'), 'warning', 6000)
    } else {
      showPullToast(translatedMessage, result.variant)
    }
    appState.isLoadingUI = false
    pullProgressStore.reset()
  } finally {
    // #314 S1: 上の cancel/push-first 分岐で既に早期解放済み（lockReleased）なら、
    // ここでは触らない。無条件に false へ戻すと、早期解放後に別の Pull が取った
    // ロックをここで消してしまう（このロックを持っていないのに解放する）窓がある。
    if (!lockReleased) {
      isPulling.value = false
    }
    await runPendingRepoSyncIfIdle()
  }
}
