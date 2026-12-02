<script lang="ts">
  /**
   * 間隔（整数）の入力欄（#346）。自動 Push の間隔・リモートの確認間隔で共用する。
   * - 入力中は下書き（draft）だけを変え、設定は書き換えない。確定（フォーカスを外す / Enter。IME 変換中の Enter は除く）で補正して保存する
   * - 許容範囲は常に表示する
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
    value,
    defaultValue,
    normalize,
    onCommit,
  }: Props = $props()

  // 保存値が変わったら（確定・戻す）下書きもそれに揃う。入力中は書き換わらない
  let draft = $derived(String(value))

  function commit() {
    const next = normalize(draft, value)
    draft = String(next)
    if (next !== value) onCommit(next)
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
    draft = String(defaultValue)
    if (value !== defaultValue) onCommit(defaultValue)
  }

  let isDefault = $derived(value === defaultValue)
</script>

<div class="interval-field">
  <label for={id}>{label}</label>
  <div class="interval-description" id="{id}-description">{description}</div>
  <div class="interval-controls">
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
    width: 6rem;
    min-width: 0;
    padding: 0.5rem;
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

  .reset-button:hover,
  .reset-button:focus-visible {
    background: var(--accent);
    color: #fff;
    border-color: var(--accent);
  }
</style>
