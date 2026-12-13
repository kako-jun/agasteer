<script lang="ts">
  import { untrack } from 'svelte'
  import { _ } from '../../lib/i18n'
  import type { Settings } from '../../lib/types'
  import { getSyncTarget } from '../../lib/sync/sync-target'
  import { readMediaRepositorySize } from '../../lib/api/media-library'
  import { formatMediaSize } from '../../lib/api/media/library'

  interface Props {
    settings: Settings
    onSettingsChange: (payload: Partial<Settings>) => void
  }

  let { settings, onSettingsChange }: Props = $props()

  // GitLab ではメディアの履歴を畳めない（削除しても容量に残る。設計書 E-1）ので、同期先が GitLab のときだけ
  // 一言添える。容量は、設定画面を開いたときと、表示中に同期先（プロジェクト・トークン）が変わったときに読み、
  // 読めなければ数字なしの文にする（#384。ほかの設定の変更では読み直さない）
  const target = $derived(getSyncTarget(settings))
  const isGitLab = $derived(target.provider === 'gitlab')
  const gitlabKey = $derived(target.provider === 'gitlab' ? target.key : null)
  const gitlabToken = $derived(target.provider === 'gitlab' ? target.token : null)
  let repositorySize = $state<number | null>(null)

  $effect(() => {
    const key = gitlabKey
    void gitlabToken
    repositorySize = null
    if (key === null) return
    let alive = true
    void readMediaRepositorySize(untrack(() => settings)).then((size) => {
      if (alive) repositorySize = size
    })
    return () => {
      alive = false
    }
  })

  function handleMediaOptimizeChange(event: Event) {
    const value = (event.target as HTMLInputElement).checked
    settings.mediaOptimizeImages = value
    onSettingsChange({ mediaOptimizeImages: value })
  }
</script>

<div class="media-optimize-field">
  <label for="media-optimize" class="checkbox-label">
    <input
      id="media-optimize"
      type="checkbox"
      checked={settings.mediaOptimizeImages ?? true}
      onchange={handleMediaOptimizeChange}
    />
    <span>{$_('settings.editor.mediaOptimize')}</span>
  </label>
  {#if isGitLab}
    <p class="media-history-note">
      {repositorySize === null
        ? $_('settings.gitlab.mediaHistoryNoteNoSize')
        : $_('settings.gitlab.mediaHistoryNote', {
            values: { size: formatMediaSize(repositorySize) },
          })}
    </p>
  {/if}
</div>

<style>
  .media-optimize-field {
    margin-top: 0.75rem;
  }

  .checkbox-label {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    cursor: pointer;
  }

  .media-history-note {
    margin: 0.25rem 0 0;
    font-size: 0.85rem;
    opacity: 0.75;
  }

  .checkbox-label input[type='checkbox'] {
    width: 18px;
    height: 18px;
    cursor: pointer;
  }
</style>
