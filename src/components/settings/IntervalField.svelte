<script lang="ts">
  import { tick } from 'svelte'

  /**
   * 間隔（整数）の入力欄（#346）。自動 Push の間隔・リモートの確認間隔で共用する。
   * - 入力中は下書き（draft）だけを変え、設定は書き換えない。確定（フォーカスを外す / Enter。IME 変換中の Enter は除く）で補正して保存する
   * - 許容範囲は常に表示する
   * - 入力欄の左右に常に表示する「−」「＋」で増減できる（#348）。入力欄の下書きがあればそれを、
   *   なければ保存値を基準に増減して直ちに保存する。最小・最大ではそれぞれ無効にする
   * - 既定値と違うときだけ、この項目だけを既定値に戻すボタンを出す（ほかの項目・設定には触れない）
   */
  interface Props {
    id: string
    label: string
    description: string
    rangeText: string
    unit: string
    resetLabel: string
    resetAriaLabel: string
    /** 「−」「＋」ボタンの aria-label（項目名と増減幅が分かる文言） */
    decreaseAriaLabel: string
    increaseAriaLabel: string
    /** 許容範囲（ボタンの無効化に使う。補正の規則そのものは normalize が持つ） */
    min: number
    max: number
    /** 1 回の増減幅 */
    step: number
    /** 保存済みの値（補正済み） */
    value: number
    defaultValue: number
    /**
     * 確定時の補正。範囲外の数値は最も近い許容値、不正な値（空・文字・「20秒」など）は
     * 第 2 引数（直前の保存値）に戻す。既定値には戻さない（打ち間違えで消えないように）
     */
    normalize: (raw: unknown, fallback: number) => number
    onCommit: (value: number) => void
  }

  let {
    id,
    label,
    description,
    rangeText,
    unit,
    resetLabel,
    resetAriaLabel,
    decreaseAriaLabel,
    increaseAriaLabel,
    min,
    max,
    step,
    value,
    defaultValue,
    normalize,
    onCommit,
  }: Props = $props()

  // 保存値が変わったら（確定・戻す）下書きもそれに揃う。入力中は書き換わらない
  let draft = $derived(String(value))

  // 連打で親の更新が反映される前に次の操作が来ても、保存が多重に走らないよう、
  // 直近に保存した値をここで持つ（親の value が変わったらそれに揃う）
  let latest = 0
  $effect.pre(() => {
    latest = value
  })

  function save(next: number) {
    draft = String(next)
    if (next !== latest) {
      latest = next
      onCommit(next)
    }
  }

  function commit() {
    save(normalize(draft, latest))
  }

  let decreaseButton: HTMLButtonElement | undefined = $state()
  let increaseButton: HTMLButtonElement | undefined = $state()

  async function stepBy(direction: 1 | -1) {
    // 基準は入力欄の下書き。不正な下書きなら直前の保存値
    const base = normalize(draft, latest)
    save(normalize(base + direction * step, latest))
    // 押したボタンが端で無効になると、フォーカスが宙に浮いて操作できなくなる。反対側のボタンへ移す
    await tick()
    const pressed = direction === 1 ? increaseButton : decreaseButton
    const other = direction === 1 ? decreaseButton : increaseButton
    if (pressed?.disabled && document.activeElement !== other) other?.focus()
  }

  function handleKeydown(event: KeyboardEvent) {
    // IME の変換確定の Enter では確定しない（変換中は isComposing、一部の環境は keyCode 229）
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      commit()
    }
  }

  function handleReset() {
    save(defaultValue)
  }

  let isDefault = $derived(value === defaultValue)
</script>

<div class="interval-field">
  <label for={id}>{label}</label>
  <div class="interval-description" id="{id}-description">{description}</div>
  <div class="interval-controls">
    <button
      type="button"
      class="step-button"
      bind:this={decreaseButton}
      onclick={() => stepBy(-1)}
      disabled={value <= min}
      aria-label={decreaseAriaLabel}
      title={decreaseAriaLabel}
    >
      <span aria-hidden="true">−</span>
    </button>
    <input
      {id}
      type="text"
      inputmode="numeric"
      autocomplete="off"
      spellcheck="false"
      value={draft}
      oninput={(e) => (draft = (e.target as HTMLInputElement).value)}
      onblur={commit}
      onkeydown={handleKeydown}
      aria-describedby="{id}-description {id}-range"
    />
    <button
      type="button"
      class="step-button"
      bind:this={increaseButton}
      onclick={() => stepBy(1)}
      disabled={value >= max}
      aria-label={increaseAriaLabel}
      title={increaseAriaLabel}
    >
      <span aria-hidden="true">+</span>
    </button>
    <span class="interval-unit">{unit}</span>
    {#if !isDefault}
      <button
        type="button"
        class="reset-button"
        onclick={handleReset}
        aria-label={resetAriaLabel}
        title={resetAriaLabel}
      >
        {resetLabel}
      </button>
    {/if}
  </div>
  <div class="interval-range" id="{id}-range">{rangeText}</div>
</div>

<style>
  .interval-field {
    display: flex;
    flex-direction: column;
    margin-top: 1rem;
  }

  label {
    display: block;
    margin-bottom: 0.25rem;
    color: var(--text);
    font-size: 0.9rem;
    font-weight: 500;
  }

  .interval-description,
  .interval-range {
    color: var(--text);
    font-size: 0.85rem;
    opacity: 0.7;
  }

  .interval-description {
    margin-bottom: 0.5rem;
  }

  .interval-range {
    margin-top: 0.25rem;
  }

  .interval-controls {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
  }

  input[type='text'] {
    box-sizing: border-box;
    width: 4.5rem;
    height: 2.75rem;
    min-width: 0;
    padding: 0 0.5rem;
    text-align: center;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--bg);
    color: var(--text);
    font-size: 0.9rem;
  }

  input[type='text']:focus {
    outline: none;
    border-color: var(--accent);
  }

  .interval-unit {
    color: var(--text);
    font-size: 0.9rem;
  }

  .step-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 2.75rem;
    height: 2.75rem;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface-1);
    color: var(--text);
    cursor: pointer;
    font-size: 1.25rem;
    line-height: 1;
  }

  /* タップ後に hover が残って色が付いたままになるのを避け、hover のあるデバイスだけに限る */
  @media (hover: hover) {
    .step-button:hover:not(:disabled) {
      background: var(--accent);
      color: #fff;
      border-color: var(--accent);
    }
  }

  .step-button:focus-visible {
    background: var(--accent);
    color: #fff;
    border-color: var(--accent);
  }

  .step-button:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .reset-button {
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--surface-1);
    color: var(--text);
    cursor: pointer;
    font-size: 0.85rem;
    white-space: nowrap;
  }

  @media (hover: hover) {
    .reset-button:hover {
      background: var(--accent);
      color: #fff;
      border-color: var(--accent);
    }
  }

  .reset-button:focus-visible {
    background: var(--accent);
    color: #fff;
    border-color: var(--accent);
  }
</style>
