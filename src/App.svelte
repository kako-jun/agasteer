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
  } from './lib/stores'
  import { _ } from './lib/i18n'

  import {
    pushToastState,
    pushToastCountdown,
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
    PAGER,
    isEdgeStart,
    shouldAbandonForVertical,
    isHorizontalLock,
    rubberBandOffset,
    decidePagerRelease,
    pagerBaseOffset,
    pagerAnimationMs,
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
  let isComposing = false
  let suppressNextClick = false

  interface DragSession {
    pointerId: number
    startX: number
    startY: number
    lastX: number
    lastTime: number
    velocity: number
    locked: boolean
    abandoned: boolean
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

  // 横スクロール可能な内側要素（コードブロック・表・CodeMirror等）が
  // ドラッグ方向にまだスクロールできるなら、そちらを優先する
  function innerCanScrollHorizontally(target: EventTarget | null, deltaX: number): boolean {
    let el = target as HTMLElement | null
    while (el && el !== pagerViewportEl) {
      if (el.scrollWidth > el.clientWidth + 1) {
        if (deltaX < 0 && el.scrollLeft < el.scrollWidth - el.clientWidth - 1) return true
        if (deltaX > 0 && el.scrollLeft > 0) return true
      }
      el = el.parentElement
    }
    return false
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
    if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return
    if (drag) return
    if (pagerBlocked() || isComposing || hasTextSelection()) return
    const width = pagerViewportEl?.clientWidth ?? 0
    if (isEdgeStart(e.clientX, width)) return // OSの戻るジェスチャーに譲る
    drag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastTime: e.timeStamp,
      velocity: 0,
      locked: false,
      abandoned: false,
    }
  }

  function handlePagerPointerMove(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointerId || drag.abandoned) return
    const dx = e.clientX - drag.startX
    const dy = e.clientY - drag.startY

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
      drag.locked = true
      pagerDragging = true
      pagerViewportEl?.setPointerCapture(e.pointerId)
    } else if (hasTextSelection()) {
      // ドラッグ中にテキスト選択が始まったら切り替えをやめて戻す
      drag.abandoned = true
      settlePager(appState.visiblePane)
      pagerDragging = false
      return
    }

    const dt = e.timeStamp - drag.lastTime
    if (dt > 0) drag.velocity = (e.clientX - drag.lastX) / dt
    drag.lastX = e.clientX
    drag.lastTime = e.timeStamp

    const width = pagerViewportEl?.clientWidth ?? 0
    const offset = pagerBaseOffset(appState.visiblePane, width) + dx
    applyTrackTransform(rubberBandOffset(offset, appState.visiblePane, width), false)
  }

  function endPagerDrag(e: PointerEvent, cancelled: boolean) {
    if (!drag || e.pointerId !== drag.pointerId) return
    const session = drag
    drag = null
    if (!session.locked) return
    pagerDragging = false
    suppressNextClick = true
    const width = pagerViewportEl?.clientWidth ?? 0
    const dx = e.clientX - session.startX
    const offset = pagerBaseOffset(appState.visiblePane, width) + dx
    const target = cancelled
      ? appState.visiblePane
      : decidePagerRelease({
          offsetPx: offset,
          velocityPxPerMs: session.velocity,
          width,
          current: appState.visiblePane,
        })
    settlePager(target)
  }

  function handlePagerClickCapture(e: MouseEvent) {
    if (suppressNextClick) {
      suppressNextClick = false
      e.stopPropagation()
      e.preventDefault()
    }
  }

  // 回転・リサイズ時: ドラッグ中でなければ見えているペインの位置に合わせる
  $effect(() => {
    const pane = appState.visiblePane
    void appState.isDualPane
    if (!pagerDragging && pagerTrackEl && pagerViewportEl) {
      applyTrackTransform(pagerBaseOffset(pane, pagerViewportEl.clientWidth), false)
    }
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
      onclickcapture={handlePagerClickCapture}
    >
      <div class="pane-divider" class:hidden={!appState.isDualPane}></div>
      <div class="pager-track" bind:this={pagerTrackEl}>
        <div
          class="left-column"
          inert={!appState.isDualPane && (pagerDragging || appState.visiblePane !== 'left')}
          aria-hidden={!appState.isDualPane && appState.visiblePane !== 'left'}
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
          aria-hidden={!appState.isDualPane && appState.visiblePane !== 'right'}
        >
          <PaneView
            pane="right"
            bind:editorViewRef={appState.rightEditorView}
            bind:previewViewRef={appState.rightPreviewView}
          />
        </div>
      </div>
      {#if !appState.isDualPane}
        <div class="pager-dots" role="tablist" aria-label="Pane">
          <button
            type="button"
            class="pager-dot"
            class:active={appState.visiblePane === 'left'}
            aria-label={$_('search.openInLeftPane')}
            aria-selected={appState.visiblePane === 'left'}
            role="tab"
            onclick={() => settlePager('left')}
          ></button>
          <button
            type="button"
            class="pager-dot"
            class:active={appState.visiblePane === 'right'}
            aria-label={$_('search.openInRightPane')}
            aria-selected={appState.visiblePane === 'right'}
            role="tab"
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
    />

    {#if appState.showInstallBanner}
      <InstallBanner onInstall={handleInstall} onDismiss={dismissInstallBanner} />
    {/if}
  </div>
{/if}
