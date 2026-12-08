<script lang="ts">
  import { onDestroy } from 'svelte'
  import { _ } from '../../lib/i18n'
  import { lightboxState, closeLightbox } from '../../lib/ui/lightbox.svelte'

  // 画像の読み込み失敗表示。src が差し替わったらリセットする
  let loadFailed = $state(false)
  $effect(() => {
    void lightboxState.value.src
    loadFailed = false
  })

  // 表示中は背面スクロールをロックし、閉じたら（例外時も）必ず復元する
  $effect(() => {
    if (!lightboxState.value.show) return
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previous
    }
  })

  // unmount 時の overflow 復元は上の $effect の cleanup に一本化する（previous 復元。
  // 固定値 '' への戻しは残さない）。ここでは開きっぱなしの状態だけ畳む（#358 レビュー n1）
  onDestroy(() => {
    if (lightboxState.value.show) {
      closeLightbox()
    }
  })

  function handleKeydown(e: KeyboardEvent) {
    if (!lightboxState.value.show) return
    if (e.key === 'Escape') {
      e.preventDefault()
      closeLightbox()
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if lightboxState.value.show}
  <!-- role="dialog" にイベントハンドラを付けているのは、画像内のクリックがオーバーレイに伝播してライトボックスが閉じるのを防止するため（Modal.svelte と同型） -->
  <!-- Esc は svelte:window ハンドラが担うため overlay 側の重複は持たない（#358 レビュー n3）。
       role="button" のキーボード対応は window ハンドラが担う -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_click_events_have_key_events -->
  <div
    class="lightbox-overlay"
    onclick={closeLightbox}
    role="button"
    tabindex="-1"
    aria-label={$_('common.close')}
  >
    <button
      class="lightbox-close"
      onclick={closeLightbox}
      aria-label={$_('common.close')}
      title={$_('common.close')}
    >
      <span aria-hidden="true">×</span>
    </button>
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="lightbox-content"
      onclick={(e) => {
        e.stopPropagation()
      }}
      onkeydown={(e) => {
        // Esc は止めず window ハンドラに届ける。エラー表示中の閉じるボタンに
        // フォーカスがある状態でも Esc で閉じられるようにする（#358 レビュー s4）
        if (e.key === 'Escape') return
        e.stopPropagation()
      }}
      role="dialog"
      aria-modal="true"
      aria-label={lightboxState.value.alt}
      tabindex="-1"
    >
      {#if loadFailed}
        <div class="lightbox-error">
          <p>{$_('media.lightbox.loadFailed')}</p>
          <button class="lightbox-error-close" onclick={closeLightbox}>
            {$_('common.close')}
          </button>
        </div>
      {:else}
        <img
          class="lightbox-image"
          src={lightboxState.value.src}
          alt={lightboxState.value.alt}
          onerror={() => {
            loadFailed = true
          }}
        />
      {/if}
    </div>
  </div>
{/if}

<style>
  .lightbox-overlay {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    align-items: center;
    justify-content: center;
    /* 確認ダイアログ（Modal: 1000）を優先するため下に置く。削除実行時は
       ライブラリ側が先に閉じるので実質同時表示は起きない（#358） */
    z-index: 900;
    padding: 1rem;
    padding-bottom: max(1rem, env(safe-area-inset-bottom));
    padding-top: max(1rem, env(safe-area-inset-top));
    box-sizing: border-box;
  }

  .lightbox-content {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    max-width: 100%;
    max-height: 100%;
  }

  .lightbox-image {
    /* 画面より小さい画像は引き伸ばさない（原寸上限） */
    max-width: 92vw;
    max-height: 92vh;
    object-fit: contain;
    display: block;
    border-radius: 8px;
    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.3);
  }

  .lightbox-close {
    position: absolute;
    top: max(0.5rem, env(safe-area-inset-top));
    right: max(0.5rem, env(safe-area-inset-right));
    min-width: 44px;
    min-height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text);
    font-size: 1.5rem;
    line-height: 1;
    cursor: pointer;
  }

  .lightbox-close:hover {
    opacity: 0.7;
  }

  .lightbox-error {
    background: var(--bg);
    padding: 2rem;
    border-radius: 8px;
    max-width: 400px;
    width: 90%;
    text-align: center;
  }

  .lightbox-error p {
    margin: 0 0 1.5rem;
    color: var(--text);
  }

  .lightbox-error-close {
    padding: 0.5rem 1rem;
    border: none;
    border-radius: 4px;
    cursor: pointer;
    font-size: 0.9rem;
    background: var(--accent);
    color: white;
  }
</style>
