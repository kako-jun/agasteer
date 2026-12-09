<script lang="ts">
  /**
   * メディアライブラリ画面（#250・初版: 一覧＋削除のみ）
   *
   * View='media' としてペインにフルスクリーン表示する（settings と同じフルスクリーン流儀）。
   * ワールド（Home/Archive）とは独立し、note/leaf/push の契約は持たない。
   *
   * - マウント時に listMediaAssets で一覧取得（loading/空/エラー再試行を表示）
   * - 画像は resolveMedia→Blob URL でサムネイル（表示領域に入ったものだけ遅延解決）
   * - 動画/音声/zip は拡張子ラベルのプレースホルダ
   * - 削除は確認ダイアログ（参照中ノートが壊れる旨を警告）→ deleteMediaAsset
   * - Blob URL は画面破棄時にすべて revoke（リーク防止）
   */
  import { onMount, onDestroy } from 'svelte'
  import { _ } from '../../lib/i18n'
  import type { Settings } from '../../lib/types'
  import { listMediaAssets, deleteMediaAsset, type MediaAsset } from '../../lib/api/media-library'
  import { resolveMedia } from '../../lib/api/media'
  import { formatMediaSize } from '../../lib/api/media/library'
  import { createMediaLibraryController } from '../../lib/media/library-controller.svelte'
  import { shouldCloseLightboxAfterDelete } from '../../lib/media/lightbox-close'
  import {
    confirmAsync,
    showPushToast,
    openLightbox,
    closeLightbox,
    lightboxState,
  } from '../../lib/ui'
  import { leaves, archiveLeaves, isArchiveLoaded, offlineLeafStore } from '../../lib/stores'
  import LeafSpinner from '../icons/LeafSpinner.svelte'
  import ArrowLeftIcon from '../icons/ArrowLeftIcon.svelte'
  import DeleteIcon from '../icons/DeleteIcon.svelte'

  interface Props {
    settings: Settings
    /** ホーム画面へ戻る（View を home に戻す） */
    onClose: () => void
  }

  let { settings, onClose }: Props = $props()

  // 状態と IO はコントローラへ。ここは配線（observer の DOM 接続・描画）だけを持つ
  const controller = createMediaLibraryController({
    listMediaAssets,
    deleteMediaAsset,
    resolveMedia,
    confirm: (message) => confirmAsync(message),
    toast: (message, variant) => showPushToast(message, variant),
    getSettings: () => settings,
    translate: (key, values) => $_(key, values ? { values } : undefined),
    // 孤児判定（#250）用の全リーフ本文。Archive 未ロード時は complete: false で
    // 判定保留になる（誤った「未参照」バッジで削除を誘発しない）。
    // メディアは note/leaf 契約を持たない View だが、本文の読み取り専用参照は
    // 検索（SearchBar）と同じ扱いで許容する
    getReferenceContents: () => ({
      contents: [
        ...leaves.value.map((l) => l.content),
        ...archiveLeaves.value.map((l) => l.content),
        offlineLeafStore.value.content,
      ],
      complete: isArchiveLoaded.value,
    }),
  })

  // 遅延解決の観測（DOM 配線）。$state 外（描画に不要）
  const elToAsset = new Map<Element, MediaAsset>()
  let observer: IntersectionObserver | null = null

  /** 画像サムネイルのプレースホルダに付ける action。可視化されたら解決を蹴る */
  function thumbObserve(node: HTMLElement, asset: MediaAsset) {
    elToAsset.set(node, asset)
    observer?.observe(node)
    return {
      destroy() {
        observer?.unobserve(node)
        elToAsset.delete(node)
      },
    }
  }

  onMount(() => {
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const asset = elToAsset.get(entry.target)
          if (asset) void controller.resolveThumb(asset)
          observer?.unobserve(entry.target)
        }
      },
      { rootMargin: '150px' }
    )
    void controller.load()
  })

  /**
   * 削除実行時にライトボックスが同一 src を表示中なら閉じる（#358。判定は lightbox-close）。
   * revoke 済み URL の残像を出さないためのもので、削除失敗時（thumbUrls に
   * 残る）や別画像表示中は閉じない
   */
  async function handleDeleteWithLightbox(asset: MediaAsset) {
    const thumbUrl = controller.thumbUrls[asset.rawUrl]
    await controller.handleDelete(asset)
    if (
      shouldCloseLightboxAfterDelete(thumbUrl, controller.thumbUrls, asset.rawUrl, {
        show: lightboxState.value.show,
        src: lightboxState.value.src,
      })
    ) {
      closeLightbox()
    }
  }

  onDestroy(() => {
    observer?.disconnect()
    observer = null
    // dispose で全 Blob URL を revoke するため、表示中があれば先に畳む（#358 レビュー q1）
    if (
      lightboxState.value.show &&
      Object.values(controller.thumbUrls).includes(lightboxState.value.src)
    ) {
      closeLightbox()
    }
    controller.dispose()
  })
</script>

<section class="media-library">
  <div class="media-header">
    <button class="back-button" onclick={onClose} aria-label={$_('media.library.back')}>
      <ArrowLeftIcon />
    </button>
    <h2>{$_('media.library.title')}</h2>
  </div>

  {#if controller.loadState === 'loading'}
    <div class="media-status">
      <LeafSpinner size={32} />
      <span>{$_('media.library.loading')}</span>
    </div>
  {:else if controller.loadState === 'error'}
    <div class="media-status">
      <p>{$_(controller.errorMessageKey)}</p>
      <button class="retry-button" onclick={() => controller.retry()}
        >{$_('media.library.retry')}</button
      >
    </div>
  {:else}
    {#if controller.truncated}
      <!-- Trees API の上限で一覧が切り詰められた（#258。silent cap にしない） -->
      <div class="media-notice" role="status">{$_('media.library.truncated')}</div>
    {/if}
    {#if !controller.orphanCheckAvailable && controller.assets.length > 0}
      <!-- Archive 未ロード時は孤児（未参照）判定を保留する（#250） -->
      <div class="media-notice" role="status">{$_('media.library.orphanUnavailable')}</div>
    {/if}
    <!-- truncated 時は「まだ添付がありません」を出さない（切り詰めで 0 件に見えている
         可能性があり、「一部のみ表示」と並ぶと矛盾した表示になるため） -->
    {#if controller.assets.length === 0 && !controller.truncated}
      <div class="media-status media-empty">{$_('media.library.empty')}</div>
    {:else if controller.assets.length > 0}
      <div class="media-grid">
        {#each controller.assets as asset (asset.path)}
          <div class="media-card">
            <div class="media-thumb">
              {#if controller.kindOf(asset) === 'image' && controller.thumbUrls[asset.rawUrl]}
                <div
                  class="media-thumb-zoomable"
                  role="button"
                  tabindex="0"
                  aria-label={`${$_('media.lightbox.open')}: ${asset.name}`}
                  title={$_('media.lightbox.open')}
                  onclick={() => openLightbox(controller.thumbUrls[asset.rawUrl], asset.name)}
                  onkeydown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      openLightbox(controller.thumbUrls[asset.rawUrl], asset.name)
                    }
                  }}
                >
                  <img src={controller.thumbUrls[asset.rawUrl]} alt={asset.name} />
                </div>
              {:else if controller.kindOf(asset) === 'image'}
                <div class="media-thumb-placeholder" use:thumbObserve={asset}>
                  <span class="media-ext">{controller.extLabel(asset)}</span>
                </div>
              {:else}
                <div class="media-thumb-placeholder">
                  <span class="media-ext">{controller.extLabel(asset)}</span>
                </div>
              {/if}
            </div>
            <div class="media-info">
              <span class="media-name" title={asset.name}>{asset.name}</span>
              <span class="media-size">
                {formatMediaSize(asset.size)}
                {#if controller.isOrphan(asset)}
                  <span class="media-orphan" title={$_('media.library.orphanHint')}
                    >{$_('media.library.orphan')}</span
                  >
                {/if}
              </span>
            </div>
            <button
              class="media-delete"
              onclick={() => handleDeleteWithLightbox(asset)}
              disabled={controller.deletingPath === asset.path}
              title={$_('media.library.delete')}
              aria-label={$_('media.library.delete')}
            >
              <DeleteIcon />
            </button>
          </div>
        {/each}
      </div>
    {/if}
  {/if}
</section>

<style>
  .media-library {
    padding: 1rem;
    padding-bottom: 4rem;
    height: 100%;
    box-sizing: border-box;
  }

  .media-header {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 1rem;
  }

  .media-header h2 {
    margin: 0;
    font-size: 1.1rem;
    color: var(--text);
  }

  .back-button {
    display: flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    border: none;
    color: var(--text);
    cursor: pointer;
    padding: 0.25rem;
    border-radius: 6px;
    transition: opacity 0.2s;
  }

  .back-button:hover {
    opacity: 0.7;
  }

  .back-button :global(svg) {
    width: 20px;
    height: 20px;
  }

  .media-status {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    padding: 3rem 1rem;
    color: var(--text-muted);
    text-align: center;
  }

  .media-empty {
    font-size: 0.95rem;
  }

  .retry-button {
    background: var(--accent);
    color: #fff;
    border: none;
    padding: 8px 12px;
    border-radius: 6px;
    font-weight: 600;
    font-size: 0.9rem;
    cursor: pointer;
    transition: opacity 0.2s;
  }

  .retry-button:hover {
    opacity: 0.9;
  }

  .media-notice {
    padding: 0.5rem 0.75rem;
    margin-bottom: 0.75rem;
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text-muted);
    font-size: 0.8125rem;
  }

  /* DESIGN.md の Badges 仕様（surface-2 / accent / 2px 8px / 999px / 12px）に従う */
  .media-orphan {
    display: inline-block;
    margin-left: 4px;
    padding: 2px 8px;
    background: var(--surface-2);
    border-radius: 999px;
    color: var(--accent);
    font-size: 0.75rem;
    line-height: 1.4;
    vertical-align: text-bottom;
  }

  .media-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 12px;
  }

  .media-card {
    position: relative;
    display: flex;
    flex-direction: column;
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
    transition: border-color 0.2s;
  }

  .media-card:hover {
    border-color: var(--accent);
  }

  .media-thumb {
    aspect-ratio: 1 / 1;
    background: var(--surface-2);
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }

  .media-thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  /* 解決済み画像のクリック領域（#358）。未解決・非画像は対象外のまま */
  .media-thumb-zoomable {
    width: 100%;
    height: 100%;
    cursor: zoom-in;
  }

  .media-thumb-zoomable:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .media-thumb-placeholder {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .media-ext {
    font-size: 0.8125rem;
    font-weight: 600;
    letter-spacing: 0.05em;
    color: var(--text-muted);
  }

  .media-info {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 0.5rem;
    min-width: 0;
  }

  .media-name {
    font-size: 0.8125rem;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .media-size {
    font-size: 0.75rem;
    color: var(--text-muted);
  }

  .media-delete {
    position: absolute;
    top: 6px;
    right: 6px;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--error);
    cursor: pointer;
    opacity: 0.85;
    transition:
      opacity 0.2s,
      border-color 0.2s;
  }

  .media-delete:hover:not(:disabled) {
    opacity: 1;
    border-color: var(--error);
  }

  .media-delete:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .media-delete :global(svg) {
    width: 16px;
    height: 16px;
  }
</style>
