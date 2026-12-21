<script lang="ts">
  interface Props {
    pullMessage?: string
    pullVariant?: 'success' | 'error' | 'warning' | ''
    pushMessage?: string
    pushVariant?: 'success' | 'error' | ''
    /** Push 中の残りステージ数（5→1）。null なら非表示（#238） */
    pushCountdown?: number | null
    /** Push トーストのアクション（再確認中のキャンセル等。#316）。null なら非表示 */
    pushAction?: { label: string; run: () => void } | null
  }

  let {
    pullMessage = '',
    pullVariant = '',
    pushMessage = '',
    pushVariant = '',
    pushCountdown = null,
    pushAction = null,
  }: Props = $props()
</script>

{#if pullMessage || pushMessage}
  <div class="toast-stack">
    {#if pullMessage}
      <div
        class="toast"
        class:success={pullVariant === 'success'}
        class:error={pullVariant === 'error'}
        class:warning={pullVariant === 'warning'}
      >
        {pullMessage}
      </div>
    {/if}
    {#if pushMessage}
      <div
        class="toast"
        class:success={pushVariant === 'success'}
        class:error={pushVariant === 'error'}
        class:with-countdown={pushCountdown !== null}
      >
        {#if pushCountdown !== null}
          <!-- #238: FF 風カウントダウン（残りステージ数）。2行目にセンタリング表示 -->
          <span class="message">{pushMessage}</span>
          <span class="countdown" aria-live="polite">{pushCountdown}</span>
        {:else}
          {pushMessage}
        {/if}
        {#if pushAction}
          <!-- #316: 再確認中のキャンセル。トーストはペインのガラス効果（inert）の外にあるため押せる -->
          <button type="button" class="toast-action" onclick={() => pushAction.run()}>
            {pushAction.label}
          </button>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  .toast-stack {
    position: fixed;
    top: 12px;
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    flex-direction: column;
    gap: 8px;
    z-index: 2000;
    align-items: center;
  }

  .toast {
    background: var(--surface-1);
    color: var(--text);
    border: 2px solid color-mix(in srgb, var(--text) 40%, var(--bg) 60%);
    border-radius: 8px;
    padding: 0.5rem 0.75rem;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
    font-size: 0.9rem;
    min-width: 140px;
    /* 本文を1行に収める幅まで広げ、max-width で画面幅にキャップ（#270） */
    width: max-content;
    max-width: calc(100vw - 24px);
    text-align: center;
    overflow-wrap: anywhere;
    text-shadow: 1px 1px 2px rgba(255, 255, 255, 0.8);
    display: flex;
    align-items: center;
    justify-content: center;
    line-height: 1.4;
  }

  /* #316: トースト内のアクション（キャンセル）ボタン */
  .toast-action {
    margin-left: 0.5rem;
    padding: 0.15rem 0.6rem;
    border: 1px solid currentColor;
    border-radius: 6px;
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }

  /* #238: FF 風カウントダウン付きの2行レイアウト */
  .toast.with-countdown {
    flex-direction: column;
    gap: 4px;
    line-height: 1.2;
  }

  /* 残りステージ数。サイズは本文（.toast の 0.9rem）を継承する */
  .countdown {
    font-weight: 600;
    text-align: center;
    animation: countdown-pulse 1.5s ease-in-out infinite;
  }

  /* 生存表示: アップロード中（最長ステージ）でも動いていることが伝わる脈動 */
  @keyframes countdown-pulse {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.55;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .countdown {
      animation: none;
    }
  }

  .toast.success {
    background: color-mix(in srgb, var(--accent) 30%, var(--surface-1) 70%);
  }

  .toast.error {
    background: color-mix(in srgb, var(--error) 30%, var(--surface-1) 70%);
  }

  /* #394: 警告（成功したが、気づいてほしいこと）。エラーより弱い色で、枠は太字にしない */
  .toast.warning {
    background: color-mix(in srgb, var(--error) 15%, var(--surface-1) 85%);
  }

  /* ダークテーマ: 白い枠、黒い影、エラー時は直接エラー色 */
  :global([data-theme='dotsD']) .toast,
  :global([data-theme='dotsF']) .toast,
  :global([data-theme='greenboard']) .toast {
    border-color: #ffffff;
    text-shadow: 1px 1px 2px rgba(0, 0, 0, 0.8);
  }

  :global([data-theme='dotsD']) .toast.error,
  :global([data-theme='dotsF']) .toast.error,
  :global([data-theme='greenboard']) .toast.error {
    background: var(--error);
  }

  /* #394: 警告もダークテーマでは、エラーより薄い色を直接重ねる（白い枠・白文字で読める濃さ） */
  :global([data-theme='dotsD']) .toast.warning,
  :global([data-theme='dotsF']) .toast.warning,
  :global([data-theme='greenboard']) .toast.warning {
    background: color-mix(in srgb, var(--error) 40%, var(--surface-1) 60%);
  }
</style>
