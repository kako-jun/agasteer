<script lang="ts">
  import { onMount, untrack } from 'svelte'
  import { _, locale } from '../../lib/i18n'
  import type { Settings } from '../../lib/types'
  import EyeIcon from '../icons/EyeIcon.svelte'
  import EyeOffIcon from '../icons/EyeOffIcon.svelte'
  import IntervalField from './IntervalField.svelte'
  import {
    AUTO_PUSH_INTERVAL_MIN_SEC,
    AUTO_PUSH_INTERVAL_MAX_SEC,
    AUTO_PUSH_INTERVAL_DEFAULT_SEC,
    REMOTE_CHECK_INTERVAL_MIN_MIN,
    REMOTE_CHECK_INTERVAL_MAX_MIN,
    REMOTE_CHECK_INTERVAL_DEFAULT_MIN,
    AUTO_PUSH_INTERVAL_STEP_SEC,
    REMOTE_CHECK_INTERVAL_STEP_MIN,
  } from '../../lib/sync/constants'
  import {
    normalizeAutoPushIntervalSec,
    normalizeRemoteCheckIntervalMin,
  } from '../../lib/sync/intervals'
  import { getSyncTarget, parseSyncUrl } from '../../lib/sync/sync-target'

  interface Props {
    settings: Settings
    onSettingsChange: (payload: Partial<Settings>) => void
    isTesting?: boolean
    onTestConnection: () => void
  }

  let { settings, onSettingsChange, isTesting = false, onTestConnection }: Props = $props()

  type TextSettingKey = 'token' | 'gitlabToken'

  const SETUP_GUIDE_BASE = 'https://github.com/kako-jun/agasteer/blob/main/docs/user-guide'

  // #346: 確定した間隔だけを保存する（もう片方・ほかの設定には触れない）
  function commitInterval(
    payload: Pick<Settings, 'autoPushIntervalSec'> | Pick<Settings, 'remoteCheckIntervalMin'>
  ) {
    Object.assign(settings, payload)
    onSettingsChange(payload)
  }

  function handleTextInput(key: TextSettingKey, event: Event) {
    const value = (event.target as HTMLInputElement).value
    onSettingsChange({ [key]: value } as Partial<Settings>)
  }

  /**
   * 保存済みのリポジトリ欄から決まる同期先（認識前は null）。見出し・トークン欄・案内の出し分けに使う
   * （§3.3・§3.5。入力途中の文字では切り替えない＝確定した値だけを見る）
   */
  let provider = $derived(getSyncTarget(settings).provider)
  /** トークンを書く設定のキー。同期先ごとに別に持つ（GitHub は token、GitLab は gitlabToken。§1.9） */
  let tokenField = $derived<TextSettingKey>(provider === 'gitlab' ? 'gitlabToken' : 'token')
  let tokenValue = $derived(settings[tokenField] ?? '')
  let tokenInputId = $derived(provider === 'gitlab' ? 'gitlab-token' : 'github-token')
  /**
   * 認識前（未入力・未認識）はトークン欄を無効にする（§3.3）。先にトークンを貼ると、どちらの同期先の
   * トークンか決まらないまま GitHub の `token` に書いてしまう（GitLab の `glpat-` を GitHub のキーに保存する・
   * GitHub から移る人が GitHub のトークンを上書きして失う）ので、リポジトリ欄を先に入れてもらう。
   * 既に保存されている値は消さない（欄には伏せたまま出す。平文表示・コピーのボタンは出さない）
   */
  let tokenDisabled = $derived(provider === null)

  /** 手順書（GitLab の手順書は gitlab-setup.md。トークンのリンクのアンカーは手順書の「2.」の見出しに合わせる） */
  let guideFile = $derived(provider === 'gitlab' ? 'gitlab-setup.md' : 'github-setup.md')

  let setupGuideUrl = $derived(
    (() => {
      const lang = $locale?.startsWith('ja') ? 'ja' : 'en'
      return `${SETUP_GUIDE_BASE}/${lang}/${guideFile}`
    })()
  )

  let tokenGuideUrl = $derived(
    (() => {
      const lang = $locale?.startsWith('ja') ? 'ja' : 'en'
      const anchor =
        provider === 'gitlab'
          ? lang === 'ja'
            ? '#2-personal-access-token-を作る'
            : '#2-create-a-personal-access-token'
          : lang === 'ja'
            ? '#2-personal-access-tokenを取得する'
            : '#2-obtain-a-personal-access-token'
      return `${SETUP_GUIDE_BASE}/${lang}/${guideFile}${anchor}`
    })()
  )

  let tokenCopied = $state(false)
  // トークンを平文で表示中か。コンポーネント破棄（設定を閉じる）で false に戻る
  let tokenVisible = $state(false)

  // リポジトリ欄の入力中の文字。打っている途中では設定に書かない（確定＝blur・Enter・履歴の選択で書く。
  // URL は打つ途中でも認識できる形になるので、1 打鍵ごとに書くとリポの切替が走ってしまう。#378・設計書 §3.1）
  // 設定画面を開いている間に settings.repoName が外から変わる経路は無い（変えるのはこの欄だけ）ので、初期値だけ取る
  let repoDraft = $state(untrack(() => settings.repoName || ''))
  let repoEditing = $state(false)
  let initialRepoKey: string | null = null

  /** 欄の下の案内（確定できなかった値・今の保存値が認識できないとき）。入力中は出さない */
  let repoHint = $derived.by(() => {
    if (repoEditing || repoDraft.trim() === '') return null
    const parsed = parseSyncUrl(repoDraft)
    if (!('error' in parsed)) return null
    if (parsed.error === 'credentials') return 'settings.sync.credentialsInUrl'
    if (parsed.error === 'unsupportedHost') return 'settings.sync.unsupportedHost'
    return 'settings.sync.unrecognizedUrl'
  })

  /** 「リポジトリを開く」リンク。入力された URL（旧形式は GitHub の URL に直したもの）。認識できない値では出さない */
  let repoLinkUrl = $derived.by(() => {
    const parsed = parseSyncUrl(settings.repoName || '')
    return 'error' in parsed ? null : parsed.url
  })

  function repoKeyOf(value: string | undefined): string | null {
    return getSyncTarget({ repoName: value ?? '' }).key
  }

  /** 履歴に同じリポ（保存キーが同じ）が無ければ先頭に足す。綴りだけ違う重複を作らない */
  function addToHistory(value: string) {
    const key = repoKeyOf(value)
    if (!value || repoHistory.some((h) => repoKeyOf(h) === key)) return
    const updated = [value, ...repoHistory]
    settings.repoHistory = updated
    onSettingsChange({ repoHistory: updated })
  }

  // Combo-box state
  let dropdownOpen = $state(false)
  let comboBoxRef: HTMLDivElement

  let repoHistory = $derived(settings.repoHistory || [])

  onMount(() => {
    initialRepoKey = repoKeyOf(settings.repoName)

    // Ensure current repoName is in history
    if (settings.repoName) addToHistory(settings.repoName)

    // 入力中のまま設定を閉じても、打った値を確定する（blur が来ない閉じ方がある）
    return () => {
      if (repoEditing) commitRepo()
    }
  })

  let repoChanged = $derived(
    initialRepoKey !== null && repoKeyOf(settings.repoName) !== initialRepoKey
  )

  function handleRepoInput(event: Event) {
    repoDraft = (event.target as HTMLInputElement).value
    repoEditing = true
  }

  /**
   * 入力の確定。認識できた値だけを設定に書く（認識できない値・認証情報つきの URL は書かず、欄に残して案内を出す）。
   * 書く値: URL は正規形（https・小文字のホスト・`.git`/クエリ/末尾 `/` なし）。URL でない `owner/repo` は
   * 打った形のまま（読みの互換 R1。URL への書き換えは R2）。空にしたときは空を書く
   */
  function commitRepo() {
    repoEditing = false
    const text = repoDraft.trim()
    if (text === '') {
      repoDraft = ''
      if (settings.repoName !== '') onSettingsChange({ repoName: '' })
      return
    }
    const parsed = parseSyncUrl(text)
    if ('error' in parsed) return
    const value = parsed.legacy ? text : parsed.url
    repoDraft = value
    if (value !== settings.repoName) onSettingsChange({ repoName: value })
    addToHistory(value)
  }

  function handleRepoKeydown(event: KeyboardEvent) {
    // IME の変換確定の Enter では確定しない（変換途中の文字列で案内が出るのを防ぐ）
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') commitRepo()
  }

  function selectRepo(repo: string) {
    repoDraft = repo
    commitRepo()
    dropdownOpen = false
  }

  function removeRepo(repo: string, event: Event) {
    event.stopPropagation()
    const updated = repoHistory.filter((r) => r !== repo)
    settings.repoHistory = updated
    onSettingsChange({ repoHistory: updated })
    // If removing the current repo, don't clear the input
  }

  function toggleDropdown() {
    dropdownOpen = !dropdownOpen
  }

  function handleClickOutside(event: MouseEvent) {
    if (comboBoxRef && !comboBoxRef.contains(event.target as Node)) {
      dropdownOpen = false
    }
  }

  // トークンが空になったら（全消し）平文表示を解除する。次に貼ったトークンが平文で出ないように。
  // 同期先が変わって欄の中身が別のトークンになったときも解除する（下の $effect）
  $effect(() => {
    if (!tokenValue || tokenDisabled) tokenVisible = false
  })
  let shownTokenField: TextSettingKey | null = null
  $effect(() => {
    if (shownTokenField !== null && shownTokenField !== tokenField) tokenVisible = false
    shownTokenField = tokenField
  })

  function hideTokenWhenPageHidden() {
    if (document.visibilityState === 'hidden') tokenVisible = false
  }

  async function copyToken() {
    if (!tokenValue) return
    try {
      await navigator.clipboard.writeText(tokenValue)
      tokenCopied = true
      setTimeout(() => {
        tokenCopied = false
      }, 2000)
    } catch {
      // Clipboard API failed, ignore
    }
  }
</script>

<svelte:window onclick={handleClickOutside} />
<svelte:document onvisibilitychange={hideTokenWhenPageHidden} />

<div class="github-settings">
  <!-- 認識前（未入力・未認識）は中立の見出し。認識後は {provider}連携（§3.3） -->
  <h3>{provider === null ? $_('settings.sync.title') : $_('settings.github.title')}</h3>
  <div class="form-row">
    <!-- Token field (LEFT) -->
    <div class="form-field">
      <div class="label-with-help">
        <label for={tokenInputId}
          >{$_('settings.github.token')} <span class="required">*</span></label
        >
        <a
          href={tokenGuideUrl}
          target="_blank"
          rel="noopener noreferrer"
          class="help-icon"
          title="How to get a Personal Access Token"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <circle cx="12" cy="12" r="10" />
            <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
        </a>
      </div>
      <div class="input-with-button">
        <input
          id={tokenInputId}
          type={tokenVisible && !tokenDisabled ? 'text' : 'password'}
          disabled={tokenDisabled}
          aria-describedby={tokenDisabled
            ? 'token-hint'
            : provider === 'gitlab'
              ? 'gitlab-token-note'
              : undefined}
          autocomplete="off"
          spellcheck="false"
          autocapitalize="off"
          autocorrect="off"
          value={tokenValue}
          oninput={(e) => handleTextInput(tokenField, e)}
          placeholder={provider === 'gitlab'
            ? $_('settings.gitlab.tokenPlaceholder')
            : $_('settings.github.tokenPlaceholder')}
        />
        {#if tokenValue && !tokenDisabled}
          <button
            type="button"
            class="copy-button token-visibility-button"
            onclick={() => (tokenVisible = !tokenVisible)}
            aria-label={tokenVisible
              ? $_('settings.github.hideToken')
              : $_('settings.github.showToken')}
            title={tokenVisible ? $_('settings.github.hideToken') : $_('settings.github.showToken')}
          >
            <span class="token-visibility-icon">
              {#if tokenVisible}<EyeOffIcon />{:else}<EyeIcon />{/if}
            </span>
          </button>
          <button
            type="button"
            class="copy-button"
            class:copied={tokenCopied}
            onclick={copyToken}
            title={tokenCopied ? 'Copied!' : 'Copy token'}
          >
            {#if tokenCopied}
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <polyline points="20 6 9 17 4 12" />
              </svg>
            {:else}
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
            {/if}
          </button>
        {/if}
      </div>
      {#if tokenDisabled}
        <!-- 認識前は、何を先にすればよいかを 1 行で出す（§3.3。欄を隠さない） -->
        <div class="field-note" id="token-hint">{$_('settings.sync.enterUrlFirst')}</div>
      {:else if provider === 'gitlab'}
        <!-- GitLab のときだけ: トークンの種類・対象・期限の 1 行（§3.3 の 4・§3.4 の tokenNote） -->
        <div class="field-note" id="gitlab-token-note">{$_('settings.gitlab.tokenNote')}</div>
      {/if}
    </div>

    <!-- Repository field (RIGHT) with combo-box -->
    <div class="form-field">
      <div class="label-with-help">
        <label for="repo-name"
          >{$_('settings.github.repoName')} <span class="required">*</span></label
        >
        <a
          href={setupGuideUrl}
          target="_blank"
          rel="noopener noreferrer"
          class="help-icon"
          title={$_('settings.github.setupGuideTitle')}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <circle cx="12" cy="12" r="10" />
            <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
        </a>
      </div>
      <div class="combo-box" bind:this={comboBoxRef}>
        <div class="input-with-button">
          <input
            id="repo-name"
            type="text"
            value={repoDraft}
            oninput={handleRepoInput}
            onblur={commitRepo}
            onkeydown={handleRepoKeydown}
            aria-describedby={repoHint ? 'repo-hint' : undefined}
            placeholder={provider === 'gitlab'
              ? $_('settings.gitlab.repoPlaceholder')
              : $_('settings.github.repoPlaceholder')}
          />
          {#if repoHistory.length > 0}
            <button
              type="button"
              class="dropdown-toggle"
              onclick={toggleDropdown}
              title="Recent repositories"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                class:flipped={dropdownOpen}
              >
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>
          {/if}
          {#if repoLinkUrl}
            <a
              href={repoLinkUrl}
              target="_blank"
              rel="noopener noreferrer"
              class="repo-link-button"
              title={$_('settings.github.openRepoTitle')}
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                <polyline points="15 3 21 3 21 9" />
                <line x1="10" y1="14" x2="21" y2="3" />
              </svg>
            </a>
          {/if}
        </div>
        {#if dropdownOpen && repoHistory.length > 0}
          <ul class="dropdown-list">
            {#each repoHistory as repo}
              <li
                class="dropdown-item"
                class:active={repoKeyOf(repo) === repoKeyOf(settings.repoName)}
              >
                <button type="button" class="dropdown-item-select" onclick={() => selectRepo(repo)}>
                  {repo}
                </button>
                <button
                  type="button"
                  class="dropdown-item-remove"
                  onclick={(e) => removeRepo(repo, e)}
                  title={$_('settings.github.removeRepo')}
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                  >
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
      {#if repoHint}
        <div class="repo-change-warning" id="repo-hint" role="status" aria-live="polite">
          {$_(repoHint)}
        </div>
      {/if}
      {#if repoChanged}
        <div class="repo-change-warning">
          {$_('settings.github.repoChangeWarning')}
        </div>
      {/if}
    </div>
  </div>
  <div class="test-actions">
    <button type="button" class="test-button" onclick={onTestConnection} disabled={isTesting}>
      <svg class="test-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path
          d="M22 11.08V12a10 10 0 1 1-5.93-9.14"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <polyline
          points="22 4 12 14.01 9 11.01"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
      {isTesting ? $_('settings.github.testing') : $_('settings.github.testConnection')}
    </button>
  </div>

  <!-- #346: 自動 Push の間隔・リモートの確認間隔（端末ごとの設定。2 つは独立） -->
  <IntervalField
    id="auto-push-interval"
    label={$_('settings.github.autoPushInterval.label')}
    description={$_('settings.github.autoPushInterval.description')}
    rangeText={$_('settings.github.autoPushInterval.range', {
      values: {
        min: AUTO_PUSH_INTERVAL_MIN_SEC,
        max: AUTO_PUSH_INTERVAL_MAX_SEC,
        default: AUTO_PUSH_INTERVAL_DEFAULT_SEC,
      },
    })}
    unit={$_('settings.github.autoPushInterval.unit')}
    resetLabel={$_('settings.github.resetToDefault')}
    resetAriaLabel={$_('settings.github.autoPushInterval.resetAria')}
    decreaseAriaLabel={$_('settings.github.autoPushInterval.decreaseAria', {
      values: { step: AUTO_PUSH_INTERVAL_STEP_SEC },
    })}
    increaseAriaLabel={$_('settings.github.autoPushInterval.increaseAria', {
      values: { step: AUTO_PUSH_INTERVAL_STEP_SEC },
    })}
    min={AUTO_PUSH_INTERVAL_MIN_SEC}
    max={AUTO_PUSH_INTERVAL_MAX_SEC}
    step={AUTO_PUSH_INTERVAL_STEP_SEC}
    value={normalizeAutoPushIntervalSec(settings.autoPushIntervalSec)}
    defaultValue={AUTO_PUSH_INTERVAL_DEFAULT_SEC}
    normalize={normalizeAutoPushIntervalSec}
    onCommit={(v) => commitInterval({ autoPushIntervalSec: v })}
  />
  <IntervalField
    id="remote-check-interval"
    label={$_('settings.github.remoteCheckInterval.label')}
    description={$_('settings.github.remoteCheckInterval.description')}
    rangeText={$_('settings.github.remoteCheckInterval.range', {
      values: {
        min: REMOTE_CHECK_INTERVAL_MIN_MIN,
        max: REMOTE_CHECK_INTERVAL_MAX_MIN,
        default: REMOTE_CHECK_INTERVAL_DEFAULT_MIN,
      },
    })}
    unit={$_('settings.github.remoteCheckInterval.unit')}
    resetLabel={$_('settings.github.resetToDefault')}
    resetAriaLabel={$_('settings.github.remoteCheckInterval.resetAria')}
    decreaseAriaLabel={$_('settings.github.remoteCheckInterval.decreaseAria', {
      values: { step: REMOTE_CHECK_INTERVAL_STEP_MIN },
    })}
    increaseAriaLabel={$_('settings.github.remoteCheckInterval.increaseAria', {
      values: { step: REMOTE_CHECK_INTERVAL_STEP_MIN },
    })}
    min={REMOTE_CHECK_INTERVAL_MIN_MIN}
    max={REMOTE_CHECK_INTERVAL_MAX_MIN}
    step={REMOTE_CHECK_INTERVAL_STEP_MIN}
    value={normalizeRemoteCheckIntervalMin(settings.remoteCheckIntervalMin)}
    defaultValue={REMOTE_CHECK_INTERVAL_DEFAULT_MIN}
    normalize={normalizeRemoteCheckIntervalMin}
    onCommit={(v) => commitInterval({ remoteCheckIntervalMin: v })}
  />
</div>

<style>
  .repo-change-warning {
    margin-top: 0.5rem;
    padding: 0.5rem 0.75rem;
    background: color-mix(in srgb, var(--error) 15%, var(--bg) 85%);
    border: 1px solid var(--error);
    border-radius: 4px;
    color: var(--error);
    font-size: 0.85rem;
  }

  .github-settings {
    margin-bottom: 2rem;
  }

  h3 {
    margin-top: 0;
    margin-bottom: 2rem;
    color: var(--text);
  }

  .form-row {
    display: flex;
    gap: 1rem;
    margin-bottom: 1rem;
  }

  .form-field {
    flex: 1;
    display: flex;
    flex-direction: column;
  }

  label {
    display: block;
    margin-bottom: 0.5rem;
    color: var(--text);
    font-size: 0.9rem;
    font-weight: 500;
  }

  .required {
    color: #e74c3c;
    font-weight: bold;
  }

  .input-with-button {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }

  .input-with-button input {
    flex: 1;
  }

  .repo-link-button {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.5rem;
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: 4px;
    color: var(--text);
    text-decoration: none;
    cursor: pointer;
    transition: all 0.2s;
    flex-shrink: 0;
  }

  .repo-link-button:hover {
    background: var(--accent);
    color: white;
    border-color: var(--accent);
  }

  .copy-button {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.5rem;
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: 4px;
    color: var(--text);
    cursor: pointer;
    transition: all 0.2s;
    flex-shrink: 0;
  }

  .copy-button:hover {
    background: var(--accent);
    color: white;
    border-color: var(--accent);
  }

  .copy-button.copied {
    background: #27ae60;
    color: white;
    border-color: #27ae60;
  }

  .field-note {
    margin-top: 0.5rem;
    color: var(--text);
    font-size: 0.85rem;
    opacity: 0.7;
  }

  input:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .token-visibility-icon {
    display: flex;
    width: 16px;
    height: 16px;
  }

  input[type='text'],
  input[type='password'] {
    min-width: 0;
    padding: 0.5rem;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--bg);
    color: var(--text);
    font-size: 0.9rem;
  }

  input[type='text']:focus,
  input[type='password']:focus {
    outline: none;
    border-color: var(--accent);
  }

  /* Combo-box styles */
  .combo-box {
    position: relative;
  }

  .dropdown-toggle {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.5rem;
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: 4px;
    color: var(--text);
    cursor: pointer;
    transition: all 0.2s;
    flex-shrink: 0;
  }

  .dropdown-toggle:hover {
    background: var(--accent);
    color: white;
    border-color: var(--accent);
  }

  .dropdown-toggle svg.flipped {
    transform: rotate(180deg);
  }

  .dropdown-toggle svg {
    transition: transform 0.2s;
  }

  .dropdown-list {
    position: absolute;
    top: 100%;
    left: 0;
    right: 0;
    margin: 0.25rem 0 0;
    padding: 0;
    list-style: none;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 4px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
    z-index: 100;
    max-height: 200px;
    overflow-y: auto;
  }

  .dropdown-item {
    display: flex;
    align-items: center;
  }

  .dropdown-item.active {
    background: color-mix(in srgb, var(--accent) 15%, var(--bg) 85%);
  }

  .dropdown-item-select {
    flex: 1;
    padding: 0.5rem 0.75rem;
    background: none;
    border: none;
    color: var(--text);
    font-size: 0.9rem;
    text-align: left;
    justify-content: flex-start;
    cursor: pointer;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .dropdown-item-select:hover {
    background: color-mix(in srgb, var(--accent) 10%, var(--bg) 90%);
  }

  .dropdown-item-remove {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.4rem;
    margin-right: 0.25rem;
    background: none;
    border: none;
    border-radius: 3px;
    color: var(--text);
    opacity: 0.4;
    cursor: pointer;
    transition: all 0.2s;
    flex-shrink: 0;
  }

  .dropdown-item-remove:hover {
    opacity: 1;
    color: var(--error, #e74c3c);
    background: color-mix(in srgb, var(--error, #e74c3c) 10%, transparent 90%);
  }

  .test-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 1rem;
    margin-top: 0.5rem;
  }

  .test-button {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.6rem 1rem;
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text);
    font-size: 0.9rem;
    cursor: pointer;
    transition: all 0.2s;
  }

  .test-button:hover:not(:disabled) {
    background: var(--accent);
    color: white;
    border-color: var(--accent);
    transform: translateY(-1px);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
  }

  .test-button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .test-icon {
    width: 18px;
    height: 18px;
    flex-shrink: 0;
  }

  .label-with-help {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
  }

  .label-with-help label {
    margin-bottom: 0;
  }

  .help-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--accent);
    text-decoration: none;
    transition: all 0.2s;
    opacity: 0.7;
  }

  .help-icon:hover {
    opacity: 1;
    transform: scale(1.1);
  }

  @media (max-width: 600px) {
    .form-row {
      flex-direction: column;
    }
  }
</style>
