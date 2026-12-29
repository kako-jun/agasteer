<script lang="ts">
  import './App.css'
  import { onMount, setContext } from 'svelte'
  import LeafSpinner from './components/icons/LeafSpinner.svelte'

  import {
    settings,
    leftNote,
    rightNote,
    leftLeaf,
    rightLeaf,
    leftView,
    rightView,
    leftWorld,
    rightWorld,
    isStale,
    lastPulledPushCount,
    pullProgressInfo,
    focusedPane,
    isPushing,
  } from './lib/stores'
  import { _ } from './lib/i18n'

  import {
    pushToastState,
    pushToastCountdown,
    pushToastAction,
    pullToastState,
    modalState,
    showPullToast,
    closeModal,
    getBreadcrumbs as buildBreadcrumbs,
  } from './lib/ui'
  import { toggleSearch, isSearchOpen } from './lib/utils'

  import Header from './components/layout/Header.svelte'
  import ImageLightbox from './components/layout/ImageLightbox.svelte'
  import Modal from './components/layout/Modal.svelte'
  import Toast from './components/layout/Toast.svelte'
  import MoveModal from './components/layout/MoveModal.svelte'
  import SearchBar from './components/layout/SearchBar.svelte'
  import SettingsModal from './components/layout/SettingsModal.svelte'
  import WelcomeModal from './components/layout/WelcomeModal.svelte'
  import InstallBanner from './components/layout/InstallBanner.svelte'
  import PaneView from './components/layout/PaneView.svelte'

  import { paneStateStore, appState, derivedState, initApp } from './lib/app-state.svelte'

  import {
    goHome,
    selectNote,
    updateUrlFromState,
    restoreStateFromUrl,
    openUserGuide,
    handleSearchResultClick,
    swapPanes,
    copyLeftToRight,
    copyRightToLeft,
  } from './lib/pane-navigation.svelte'

  import { handleGlobalKeyDown } from './lib/keyboard-nav.svelte'
  import { lightboxState } from './lib/ui/lightbox.svelte'
  import {
    isEdgeStart,
    shouldAbandonForVertical,
    isHorizontalLock,
    rubberBandOffset,
    decidePagerRelease,
    pagerBaseOffset,
    pagerAnimationMs,
    innerElementCanScrollHorizontally,
    judgeDragSpeed,
    canScrollTowards,
    type HorizontalScrollCandidate,
  } from './lib/pane-pager'
  import type { Pane } from './lib/navigation'

  import {
    setupAppActionsAndContext,
    handleThemeChange,
    handleSettingsChange,
    handleTestConnection,
    exportNotesAsZip,
    handleImportFromOtherApps,
    pullFromGitHub,
    pushToGitHub,
    handleMoveConfirm,
    closeMoveModal,
    handleInstall,
    dismissInstallBanner,
    goSettings,
    closeSettings,
    closeWelcome,
    openSettingsFromWelcome,
  } from './lib/pane-actions-factory.svelte'

  // ========================================
  // $derived using $_ (must stay in .svelte)
  // ========================================
  let pushDisabledReason = $derived(
    derivedState.pullProgressData
      ? $_('home.leafFetched', {
          values: {
            fetched: derivedState.pullProgressData.fetched,
            total: derivedState.pullProgressData.total,
          },
        })
      : ''
  )

  // ========================================
  // $effect blocks
  // ========================================
  $effect(() => {
    appState.breadcrumbs = buildBreadcrumbs(
      leftView.value,
      leftNote.value,
      leftLeaf.value,
      derivedState.leftBreadcrumbNotes,
      'left',
      goHome,
      selectNote,
      derivedState.leftBreadcrumbLeaves
    )
  })
  $effect(() => {
    appState.breadcrumbsRight = buildBreadcrumbs(
      rightView.value,
      rightNote.value,
      rightLeaf.value,
      derivedState.rightBreadcrumbNotes,
      'right',
      goHome,
      selectNote,
      derivedState.rightBreadcrumbLeaves
    )
  })
  $effect(() => {
    document.title = settings.value.toolName
  })

  // ========================================
  // #437: 縦向きページャー（横スワイプでペイン切り替え）
  // ========================================
  let pagerViewportEl = $state<HTMLDivElement | null>(null)
  let pagerTrackEl = $state<HTMLDivElement | null>(null)
  let pagerDragging = $state(false)
  // 見ていたペインの復元は $effect より前に行う（effect 側の初回書き込みが
  // 保存値を上書きしてしまうため、コンポーネント初期化時に同期で読む）
  try {
    const saved = localStorage.getItem('agasteer.visiblePane')
    if (saved === 'left' || saved === 'right') appState.visiblePane = saved
  } catch {
    // 保持されていなければ左ペインのまま
  }
  let isComposing = false
  let suppressNextClick = false

  interface DragSession {
    pointerId: number
    startX: number
    startY: number
    samples: { x: number; time: number }[]
    locked: boolean
    abandoned: boolean
    // #446: 速さがまだ測れず、次の pointermove を待っている
    awaitingSpeed: boolean
    // #446: ゆっくりドラッグでエディタを横スクロール中ならその対象
    scroll: { el: HTMLElement; startLeft: number } | null
  }

  // 解放時点の速度は直近100msのサンプルから求める（途中で止めてから離した
  // ケースで古い速度がフリック判定に残らないように）
  function releaseVelocity(session: DragSession, endX: number, endTime: number): number {
    const windowStart = endTime - 100
    const first = session.samples.find((sm) => sm.time >= windowStart)
    if (!first || endTime <= first.time) return 0
    return (endX - first.x) / (endTime - first.time)
  }
  let drag: DragSession | null = null

  onMount(() => {
    const onCompStart = () => (isComposing = true)
    const onCompEnd = () => (isComposing = false)
    window.addEventListener('compositionstart', onCompStart)
    window.addEventListener('compositionend', onCompEnd)
    return () => {
      window.removeEventListener('compositionstart', onCompStart)
      window.removeEventListener('compositionend', onCompEnd)
    }
  })

  function pagerBlocked(): boolean {
    return (
      isPushing.value ||
      appState.isLoadingUI ||
      modalState.value.show ||
      appState.showSettings ||
      appState.showWelcome ||
      derivedState.moveModalOpen ||
      isSearchOpen.value ||
      lightboxState.value.show ||
      // OCR等のオーバーレイ（各コンポーネント local state のものも拾う）
      !!document.querySelector('.modal-overlay, .lightbox-overlay, .ocr-overlay')
    )
  }

  function hasTextSelection(): boolean {
    const sel = window.getSelection()
    return !!sel && !sel.isCollapsed && sel.toString().length > 0
  }

  // 横スクロール可能な内側要素（プレビューのコードブロック・表など）が
  // ドラッグ方向にまだスクロールできるなら、そちらを優先する。
  // 判定本体は pane-pager.ts（対象はタッチで実際に横スクロールできる
  // 要素だけ。エディタ配下と pan-y のコンテナは常に対象外。#440。
  // エディタの長行は下の scrollableEditor で別に扱う。#446）
  function innerCanScrollHorizontally(target: EventTarget | null, deltaX: number): boolean {
    const chain: HorizontalScrollCandidate[] = []
    let el = target as HTMLElement | null
    while (el && el !== pagerViewportEl) {
      const cs = getComputedStyle(el)
      chain.push({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollLeft: el.scrollLeft,
        isEditorElement: el.classList.contains('cm-scroller') || el.classList.contains('cm-editor'),
        isHorizontalScrollContainer: cs.overflowX === 'auto' || cs.overflowX === 'scroll',
        touchAllowsHorizontalPan:
          cs.touchAction === 'auto' ||
          cs.touchAction === 'manipulation' ||
          cs.touchAction.includes('pan-x'),
      })
      el = el.parentElement
    }
    return innerElementCanScrollHorizontally(chain, deltaX)
  }

  // #446: ドラッグ開始点を含むエディタが、ドラッグ方向にまだ横スクロールできるなら返す
  function scrollableEditor(target: EventTarget | null, deltaX: number): HTMLElement | null {
    const el = (target as Element | null)?.closest<HTMLElement>('.cm-scroller')
    return el && canScrollTowards(el, deltaX) ? el : null
  }

  function applyTrackTransform(offsetPx: number, animate: boolean) {
    if (!pagerTrackEl) return
    const ms = pagerAnimationMs(window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    pagerTrackEl.style.transition = animate
      ? `transform ${ms}ms cubic-bezier(0.22, 1, 0.36, 1)`
      : 'none'
    pagerTrackEl.style.transform = `translateX(${offsetPx}px)`
  }

  function settlePager(target: Pane, animate = true) {
    // 切り替え元のペインが inert/aria-hidden になる前に、その中のフォーカスを外す
    // （行き先への自動フォーカスはしない）
    if (target !== appState.visiblePane && pagerTrackEl) {
      const active = document.activeElement as HTMLElement | null
      const sourceColumn = pagerTrackEl.children[appState.visiblePane === 'left' ? 0 : 1]
      if (active && sourceColumn?.contains(active)) active.blur()
    }
    if (!pagerViewportEl) {
      appState.visiblePane = target
      focusedPane.value = target
      return
    }
    applyTrackTransform(pagerBaseOffset(target, pagerViewportEl.clientWidth), animate)
    appState.visiblePane = target
    // 切り替え先へ自動フォーカスはしない（キーボードを勝手に開かない）。
    // focusedPane は「今見えているペイン」に合わせるだけにする。
    focusedPane.value = target
  }

  function handlePagerPointerDown(e: PointerEvent) {
    if (appState.isDualPane) return
    if (e.pointerType !== 'touch') return
    if (drag) return
    if (pagerBlocked() || isComposing || hasTextSelection()) return
    const rect = pagerViewportEl?.getBoundingClientRect()
    const width = rect?.width ?? 0
    if (isEdgeStart(e.clientX - (rect?.left ?? 0), width)) return // OSの戻るジェスチャーに譲る
    drag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      samples: [{ x: e.clientX, time: e.timeStamp }],
      locked: false,
      abandoned: false,
      awaitingSpeed: false,
      scroll: null,
    }
  }

  function handlePagerPointerMove(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId || drag.abandoned) return
    const dx = e.clientX - drag.startX
    const dy = e.clientY - drag.startY

    drag.samples.push({ x: e.clientX, time: e.timeStamp })
    if (drag.samples.length > 20) drag.samples.shift()

    if (!drag.locked) {
      if (shouldAbandonForVertical(dx, dy)) {
        drag.abandoned = true
        return
      }
      if (!isHorizontalLock(dx, dy)) return
      // ロック確定時の衝突チェック: テキスト選択中・内側横スクロール優先
      if (hasTextSelection() || innerCanScrollHorizontally(e.target, dx) || pagerBlocked()) {
        drag.abandoned = true
        return
      }
      // #446: はみ出す行があるエディタ上では、ロック時の速さで
      // 横スクロールかペイン移動かを決め、指を離すまで変えない
      const editor = scrollableEditor(e.target, dx)
      if (editor) {
        const speed = judgeDragSpeed(drag.samples)
        drag.awaitingSpeed = speed === null
        if (speed === null) return
        if (speed === 'slow') drag.scroll = { el: editor, startLeft: editor.scrollLeft }
      }
      drag.locked = true
      pagerDragging = !drag.scroll
      pagerViewportEl?.setPointerCapture(e.pointerId)
    } else if (hasTextSelection()) {
      // ドラッグ中にテキスト選択が始まったら切り替えをやめて戻す
      drag.abandoned = true
      if (!drag.scroll) settlePager(appState.visiblePane)
      pagerDragging = false
      return
    }

    if (drag.scroll) {
      drag.scroll.el.scrollLeft = drag.scroll.startLeft - dx
      return
    }

    const width = pagerViewportEl?.clientWidth ?? 0
    const offset = pagerBaseOffset(appState.visiblePane, width) + dx
    applyTrackTransform(rubberBandOffset(offset, appState.visiblePane, width), false)
  }

  function endPagerDrag(e: PointerEvent, cancelled: boolean) {
    if (!drag || e.pointerId !== drag.pointerId) return
    const session = drag
    drag = null
    // #446: 止まってから1回の pointermove だけで離れた場合は、払ったとみなす
    const flicked = session.awaitingSpeed && !session.abandoned && !cancelled
    if (!session.locked && !flicked) return
    pagerDragging = false
    // click抑制は通常解放時のみ。pointercancel後はclickが来ないため
    // フラグを立てない（立てると次の正規タップを食う）。保険として失効も付ける
    if (!cancelled && !session.abandoned) {
      suppressNextClick = true
      setTimeout(() => (suppressNextClick = false), 400)
    }
    if (session.scroll) return
    const width = pagerViewportEl?.clientWidth ?? 0
    const dx = e.clientX - session.startX
    const offset = pagerBaseOffset(appState.visiblePane, width) + dx
    const target =
      cancelled || session.abandoned
        ? appState.visiblePane
        : decidePagerRelease({
            offsetPx: offset,
            velocityPxPerMs: releaseVelocity(session, e.clientX, e.timeStamp),
            width,
            current: appState.visiblePane,
          })
    settlePager(target)
  }

  // #440: ロック時に setPointerCapture でキャプチャを wrapper へ移すと、
  // 元のタッチ対象（子要素）の暗黙キャプチャが解放され、その
  // lostpointercapture がバブリングで wrapper に届いてドラッグが
  // 即座に打ち切られてしまう。wrapper 自身がキャプチャを失った
  // ときだけ打ち切る。
  function handlePagerLostPointerCapture(e: PointerEvent) {
    if (e.target !== pagerViewportEl) return
    endPagerDrag(e, true)
  }

  function handlePagerClickCapture(e: MouseEvent) {
    if (suppressNextClick) {
      suppressNextClick = false
      e.stopPropagation()
      e.preventDefault()
    }
  }

  // 回転・リサイズ時: ドラッグ中でなければ見えているペインの位置に合わせる
  let prevIsDualPane = appState.isDualPane
  $effect(() => {
    const pane = appState.visiblePane
    const dual = appState.isDualPane
    // 横向き→縦向き: 横向きで最後に操作していたペイン（focusedPane）を引き継ぐ
    if (prevIsDualPane && !dual && pane !== focusedPane.value) {
      prevIsDualPane = dual
      appState.visiblePane = focusedPane.value
      return
    }
    prevIsDualPane = dual
    // 見ていたペインを次回起動時にも保つ（URLにはペインのパスだけが入るため）
    try {
      localStorage.setItem('agasteer.visiblePane', pane)
    } catch {
      // プライベートモード等では保持しない
    }
    if (!pagerDragging && pagerTrackEl && pagerViewportEl) {
      applyTrackTransform(pagerBaseOffset(pane, pagerViewportEl.clientWidth), false)
    }
  })

  onMount(() => {
    const onResize = () => {
      if (!appState.isDualPane && !pagerDragging && pagerTrackEl && pagerViewportEl) {
        applyTrackTransform(
          pagerBaseOffset(appState.visiblePane, pagerViewportEl.clientWidth),
          false
        )
      }
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  })

  // paneState をリアクティブに更新
  $effect(() => {
    paneStateStore.value = {
      isFirstPriorityFetched: appState.isFirstPriorityFetched,
      isPullCompleted: appState.isPullCompleted,
      canPush: derivedState.canPush,
      pushDisabledReason,
      selectedIndexLeft: appState.selectedIndexLeft,
      selectedIndexRight: appState.selectedIndexRight,
      editingBreadcrumb: appState.editingBreadcrumb,
      dragOverNoteId: derivedState.dragOverNoteId,
      dragOverLeafId: derivedState.dragOverLeafId,
      loadingLeafIds: appState.loadingLeafIds,
      leafSkeletonMap: appState.leafSkeletonMap,
      lastPulledPushCount: lastPulledPushCount.value,
      currentPriorityLeaf: derivedState.currentPriorityLeaf,
      currentOfflineLeaf: derivedState.currentOfflineLeaf,
      breadcrumbs: appState.breadcrumbs,
      breadcrumbsRight: appState.breadcrumbsRight,
      showWelcome: appState.showWelcome,
      isLoadingUI: appState.isLoadingUI,
      leftWorld: leftWorld.value,
      rightWorld: rightWorld.value,
      isArchiveLoading: appState.isArchiveLoading,
    }
  })

  // ペインの状態変更をURLに反映
  $effect(() => {
    leftNote.value
    leftLeaf.value
    leftView.value
    leftWorld.value
    rightNote.value
    rightLeaf.value
    rightView.value
    rightWorld.value
    updateUrlFromState()
  })

  // ========================================
  // Context API
  // ========================================
  setContext('paneState', paneStateStore)

  const paneActions = setupAppActionsAndContext(() => pushDisabledReason)
  setContext('paneActions', paneActions)

  // ========================================
  // onMount
  // ========================================
  onMount(() => {
    return initApp({
      pullFromGitHub,
      pushToGitHub,
      restoreStateFromUrl,
      handleGlobalKeyDown,
    })
  })
</script>

{#if !appState.i18nReady}
  <!-- i18n読み込み中 -->
  <div class="i18n-loading">
    <LeafSpinner size={40} />
  </div>
{:else}
  <!-- メインアプリケーション -->
  <div class="app-container">
    <Header
      githubConfigured={derivedState.isGitHubConfigured}
      title={settings.value.toolName}
      onTitleClick={() => {
        leftWorld.value = 'home'
        rightWorld.value = 'home'
        goHome('left')
        goHome('right')
      }}
      onSettingsClick={() => {
        goSettings()
      }}
      onPull={() => pullFromGitHub(false)}
      pullDisabled={!derivedState.canPull}
      isStale={isStale.value}
      pullProgress={pullProgressInfo.value}
      pendingPull={appState.repoChangePending || appState.pendingRepoSync}
      onPullProgressClick={() => {
        if (pullProgressInfo.value) {
          showPullToast(
            $_('home.leafFetched', {
              values: {
                fetched: pullProgressInfo.value.fetched,
                total: pullProgressInfo.value.total,
              },
            })
          )
        }
      }}
      onSearchClick={toggleSearch}
      onHelpClick={openUserGuide}
      isDualPane={appState.isDualPane}
      isOperationsLocked={!appState.isFirstPriorityFetched}
      onSwapPanes={swapPanes}
      onCopyLeftToRight={copyLeftToRight}
      onCopyRightToLeft={copyRightToLeft}
    />
    <!-- 検索ドロップダウン（ヘッダー右上、検索ボタンの下） -->
    <SearchBar onResultClick={handleSearchResultClick} isDualPane={appState.isDualPane} />

    <div
      class="content-wrapper"
      class:single-pane={!appState.isDualPane}
      bind:this={pagerViewportEl}
      onpointerdown={handlePagerPointerDown}
      onpointermove={handlePagerPointerMove}
      onpointerup={(e) => endPagerDrag(e, false)}
      onpointercancel={(e) => endPagerDrag(e, true)}
      onlostpointercapture={handlePagerLostPointerCapture}
      onclickcapture={handlePagerClickCapture}
    >
      <div class="pane-divider" class:hidden={!appState.isDualPane}></div>
      <div class="pager-track" class:dragging={pagerDragging} bind:this={pagerTrackEl}>
        <div
          class="left-column"
          inert={!appState.isDualPane && (pagerDragging || appState.visiblePane !== 'left')}
          aria-hidden={!appState.isDualPane && !pagerDragging && appState.visiblePane !== 'left'}
        >
          <PaneView
            pane="left"
            bind:editorViewRef={appState.leftEditorView}
            bind:previewViewRef={appState.leftPreviewView}
          />
        </div>

        <div
          class="right-column"
          inert={!appState.isDualPane && (pagerDragging || appState.visiblePane !== 'right')}
          aria-hidden={!appState.isDualPane && !pagerDragging && appState.visiblePane !== 'right'}
        >
          <PaneView
            pane="right"
            bind:editorViewRef={appState.rightEditorView}
            bind:previewViewRef={appState.rightPreviewView}
          />
        </div>
      </div>
      {#if !appState.isDualPane}
        <div class="pager-dots" role="group" aria-label="Pane">
          <button
            type="button"
            class="pager-dot"
            class:active={appState.visiblePane === 'left'}
            aria-label={$_('pager.showLeftPane')}
            aria-pressed={appState.visiblePane === 'left'}
            onclick={() => settlePager('left')}
          ></button>
          <button
            type="button"
            class="pager-dot"
            class:active={appState.visiblePane === 'right'}
            aria-label={$_('pager.showRightPane')}
            aria-pressed={appState.visiblePane === 'right'}
            onclick={() => settlePager('right')}
          ></button>
        </div>
      {/if}
    </div>

    <MoveModal
      show={derivedState.moveModalOpen}
      notes={derivedState.moveTargetNotes}
      targetNote={derivedState.moveTargetNote}
      targetLeaf={derivedState.moveTargetLeaf}
      pane={derivedState.moveTargetPane}
      currentWorld={derivedState.moveTargetWorld}
      onConfirm={handleMoveConfirm}
      onClose={closeMoveModal}
    />

    <ImageLightbox />

    <Modal
      show={modalState.value.show}
      message={modalState.value.message}
      type={modalState.value.type}
      position={modalState.value.position}
      onConfirm={modalState.value.callback}
      onCancel={modalState.value.cancelCallback}
      onPromptSubmit={modalState.value.promptCallback}
      onChoiceSelect={modalState.value.choiceCallback}
      choiceOptions={modalState.value.choiceOptions || []}
      detail={modalState.value.detail || ''}
      placeholder={modalState.value.placeholder || ''}
      onClose={closeModal}
    />

    <SettingsModal
      show={appState.showSettings}
      settings={settings.value}
      isTesting={appState.isTesting}
      exporting={appState.isExportingZip}
      importing={appState.isImporting}
      onThemeChange={handleThemeChange}
      onSettingsChange={handleSettingsChange}
      onTestConnection={handleTestConnection}
      onExportZip={exportNotesAsZip}
      onImport={handleImportFromOtherApps}
      onClose={closeSettings}
    />

    <WelcomeModal
      show={appState.showWelcome}
      onOpenSettings={openSettingsFromWelcome}
      onClose={closeWelcome}
    />

    <Toast
      pullMessage={pullToastState.value.message}
      pullVariant={pullToastState.value.variant}
      pushMessage={pushToastState.value.message}
      pushVariant={pushToastState.value.variant}
      pushCountdown={pushToastCountdown.value}
      pushAction={pushToastAction.value}
    />

    {#if appState.showInstallBanner}
      <InstallBanner onInstall={handleInstall} onDismiss={dismissInstallBanner} />
    {/if}
  </div>
{/if}
