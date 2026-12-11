<script lang="ts">
  import { onMount, onDestroy, untrack } from 'svelte'
  import { get } from 'svelte/store'
  import { _ } from '../../lib/i18n'
  import type { Leaf } from '../../lib/types'
  import { openExternalUrl } from '../../lib/utils'
  import { settings } from '../../lib/stores'
  import { createPreviewMediaResolver } from '../../lib/preview/media-resolve'
  import { resolvePreviewImageClick } from '../../lib/preview/click-resolve'
  import { closeLightbox, lightboxState, openLightbox } from '../../lib/ui'
  import LeafSpinner from '../icons/LeafSpinner.svelte'

  interface Props {
    leaf: Leaf
    onScroll?: ((scrollTop: number, scrollHeight: number) => void) | null
    /** Priorityリンククリック時のコールバック（leafId, line） */
    onPriorityLinkClick?: ((leafId: string, line: number) => void) | null
  }

  let { leaf, onScroll = null, onPriorityLinkClick = null }: Props = $props()

  let previewSection: HTMLElement
  let previewContent = $state<HTMLElement | null>(null)
  let isScrollingSynced = false // スクロール同期中フラグ（無限ループ防止）
  let isLoading = $state(true) // marked/DOMPurifyローディング中フラグ
  let marked: any
  let DOMPurify: any

  // マークダウンをHTMLに変換してサニタイズ
  // ALLOWED_URI_REGEXP に blob: は追加しない（本文由来の任意 blob: URL まで通るため）。
  // メディアの Blob URL 差し替えは sanitize 後の DOM に対して行う（media-resolve.ts 参照）
  let htmlContent = $derived(
    isLoading
      ? ''
      : DOMPurify.sanitize(marked(leaf.content) as string, {
          ALLOWED_URI_REGEXP: /^(?:https?|mailto|tel|#):/i,
        })
  )

  // 添付メディアの表示解決（#244）: レンダリング後の DOM からメディア raw URL を検出し、
  // pending → cache → 認証 fetch で得た実体を Blob URL に差し替える
  const mediaResolver = createPreviewMediaResolver()
  $effect(() => {
    const container = previewContent
    void htmlContent // {@html} 再レンダリングのたびに再解決する
    if (!container) return
    untrack(() => {
      // 再レンダリングで対象画像が消えた場合、apply がその Blob URL を
      // revoke する。表示中が自 resolver 由来だったときは、失効 URL の
      // 残像を開き続けないよう apply 後に畳む（hasBlobUrl の所有判定）
      const wasOwned = lightboxState.value.show && mediaResolver.hasBlobUrl(lightboxState.value.src)
      mediaResolver.apply(container, settings.value, get(_))
      if (
        wasOwned &&
        lightboxState.value.show &&
        !mediaResolver.hasBlobUrl(lightboxState.value.src)
      ) {
        closeLightbox()
      }
      // リゾルバを経由しない画像（外部 URL 等）もキーボードで開けるよう
      // フォーカス可能にする。リゾルバ生成画像は buildMediaElement 側で
      // tabindex を付与済みで、ここはその残りを補う
      for (const img of Array.from(container.querySelectorAll('img'))) {
        if (img.closest('a')) continue
        img.tabIndex = 0
      }
    })
  })

  // marked/DOMPurifyを動的ロード
  async function loadMarkdownTools() {
    const [{ marked: m }, DOMPurifyModule] = await Promise.all([
      import('marked'),
      import('dompurify'),
    ])
    marked = m
    DOMPurify = DOMPurifyModule.default
    isLoading = false
  }

  onMount(async () => {
    await loadMarkdownTools()
    // リンククリックハンドラを登録
    if (previewSection) {
      previewSection.addEventListener('click', handleClick)
      previewSection.addEventListener('keydown', handleKeydown)
    }
  })

  // 外部からスクロール位置を設定する関数
  export function scrollTo(scrollTop: number) {
    if (!previewSection || isScrollingSynced) return

    isScrollingSynced = true
    previewSection.scrollTop = scrollTop
    // 次のイベントループでフラグをリセット
    setTimeout(() => {
      isScrollingSynced = false
    }, 0)
  }

  // プレビュー内容を画像Blobとして取得
  async function captureAsBlob(): Promise<Blob | null> {
    if (!previewSection || isLoading) return null

    try {
      // html2canvasを動的にインポート
      const html2canvas = (await import('html2canvas')).default

      // プレビューコンテンツの要素を取得
      const contentElement = previewSection.querySelector('.preview-content') as HTMLElement
      if (!contentElement) return null

      // スクロール位置を保存
      const originalScrollTop = previewSection.scrollTop

      // 一時的にスクロールを最上部に移動して全体をキャプチャ
      previewSection.scrollTop = 0

      // 余白付きの一時要素を作成
      const wrapper = document.createElement('div')
      wrapper.style.padding = '20px'
      wrapper.style.backgroundColor = '#ffffff'
      wrapper.style.display = 'inline-block'

      // 画像化用の固定スタイル（テーマ非依存）: 既存のCSS変数をダークトーンに上書き
      const exportVars: Record<string, string> = {
        '--bg': '#ffffff',
        '--text': '#111111',
        '--text-muted': '#444444',
        '--accent': '#111111',
        '--surface-1': '#f5f5f5',
        '--border': '#666666',
      }
      Object.entries(exportVars).forEach(([key, value]) => {
        wrapper.style.setProperty(key, value)
      })

      // コンテンツをクローンして追加
      const clonedContent = contentElement.cloneNode(true) as HTMLElement
      wrapper.appendChild(clonedContent)
      document.body.appendChild(wrapper)

      // html2canvasでキャプチャ（余白を含める）
      // 添付メディア（#244）: 解決済み <img> の blob: URL は同一オリジン扱いで描画される。
      // <video>/<audio> は html2canvas がフレームを描画しないため共有画像には映らない（既知の制約）
      const canvas = await html2canvas(wrapper, {
        backgroundColor: '#ffffff', // 白背景を強制
        scale: 1, // 等倍で出力
        logging: false,
        useCORS: true, // 外部画像対応
      })

      // 一時要素を削除
      document.body.removeChild(wrapper)

      // スクロール位置を元に戻す
      previewSection.scrollTop = originalScrollTop

      // CanvasをBlobに変換（Promise版）
      return new Promise((resolve) => {
        canvas.toBlob((blob) => {
          resolve(blob)
        })
      })
    } catch (error) {
      console.error('Failed to capture image:', error)
      throw error
    }
  }

  // プレビュー内容を画像としてダウンロード
  export async function captureAsImage(filename: string): Promise<void> {
    try {
      const blob = await captureAsBlob()
      if (!blob) return

      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${filename}.png`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
    } catch (error) {
      console.error('Failed to download image:', error)
      throw error
    }
  }

  // プレビュー内容をクリップボードにコピー
  export async function copyImageToClipboard(): Promise<void> {
    try {
      const blob = await captureAsBlob()
      if (!blob) return

      await navigator.clipboard.write([
        new ClipboardItem({
          'image/png': blob,
        }),
      ])
    } catch (error) {
      console.error('Failed to copy to clipboard:', error)
      throw error
    }
  }

  // プレビュー内容をWeb Share APIで共有
  export async function shareImage(filename: string): Promise<void> {
    try {
      const blob = await captureAsBlob()
      if (!blob) return

      // Web Share API がサポートされているか確認
      if (!navigator.share || !navigator.canShare) {
        throw new Error('Web Share API is not supported')
      }

      const file = new File([blob], `${filename}.png`, { type: 'image/png' })
      const shareData = {
        files: [file],
        title: filename,
      }

      // 共有可能か確認
      if (navigator.canShare(shareData)) {
        await navigator.share(shareData)
      } else {
        throw new Error('Cannot share this content')
      }
    } catch (error) {
      console.error('Failed to share:', error)
      throw error
    }
  }

  function handleScroll(event: Event) {
    if (isScrollingSynced || !onScroll) return
    const target = event.target as HTMLElement
    if (target) {
      onScroll(target.scrollTop, target.scrollHeight)
    }
  }

  // プレビュー内のリンククリックと画像クリックを処理
  async function handleClick(event: MouseEvent) {
    const target = event.target as HTMLElement
    const anchor = target.closest('a')
    if (!anchor) {
      // リンク無しの画像単体はライトボックスで原寸表示する（#358。振り分けは click-resolve）。
      // リンク付き画像（a > img）は既存のリンク処理を優先するため対象外
      const hit = resolvePreviewImageClick(target)
      if (hit) {
        event.preventDefault()
        openLightbox(hit.src, hit.alt)
      }
      return
    }

    const href = anchor.getAttribute('href')
    if (!href) return

    // #priority:leafId:line 形式のリンクを処理
    const priorityMatch = href.match(/^#priority:([^:]+):(\d+)$/)
    if (priorityMatch && onPriorityLinkClick) {
      event.preventDefault()
      const leafId = priorityMatch[1]
      const line = parseInt(priorityMatch[2], 10)
      onPriorityLinkClick(leafId, line)
      return
    }

    // 外部リンクの処理
    if (href.startsWith('http://') || href.startsWith('https://')) {
      event.preventDefault()
      openExternalUrl(href)
    }
  }

  // プレビュー画像のキーボード操作（ライブラリ側の Enter/Space と対称）。
  // リンク付き画像・空 src は click-resolve が対象外にするため開かない
  function handleKeydown(event: KeyboardEvent) {
    if (event.key !== 'Enter' && event.key !== ' ') return
    const target = event.target as HTMLElement
    const hit = resolvePreviewImageClick(target)
    if (hit) {
      event.preventDefault()
      openLightbox(hit.src, hit.alt)
    }
  }

  onDestroy(() => {
    if (previewSection) {
      previewSection.removeEventListener('click', handleClick)
      previewSection.removeEventListener('keydown', handleKeydown)
    }
    // プレビュー破棄時に Blob URL を全て解放する（リーク防止）。
    // 解放後に開きっぱなしだと失効 URL の残像になるため、自前解決の表示中は畳む
    // （#358 レビュー q1）。他所（メディアライブラリ等）由来の blob: 表示中は
    // 巻き添えで閉じないよう、自 resolver の所有判定を使う（#358 レビュー n1）
    if (lightboxState.value.show && mediaResolver.hasBlobUrl(lightboxState.value.src)) {
      closeLightbox()
    }
    mediaResolver.revokeAll()
  })
</script>

<section class="preview-section" bind:this={previewSection} onscroll={handleScroll}>
  {#if isLoading}
    <div class="loading-container">
      <LeafSpinner size={28} />
    </div>
  {:else}
    <div class="preview-content" bind:this={previewContent}>
      {@html htmlContent}
    </div>
  {/if}
</section>

<style>
  .preview-section {
    padding: 1rem;
    /* フレックスボックス内でオーバーフローしないように */
    flex: 1;
    min-height: 0;
    height: 100%;
    overflow: auto;
    position: relative;
  }

  .loading-container {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    display: flex;
    justify-content: center;
    align-items: center;
    background-color: var(--bg);
  }

  .preview-content {
    max-width: 800px;
    margin: 0 auto;
    font-family:
      -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif;
    font-size: 16px;
    line-height: 1.6;
    color: var(--text);
  }

  /* マークダウン要素のスタイリング */
  .preview-content :global(h1) {
    font-size: 2em;
    margin: 0.67em 0;
    font-weight: bold;
    border-bottom: 2px solid var(--accent);
    padding-bottom: 0.3em;
  }

  .preview-content :global(h2) {
    font-size: 1.5em;
    margin: 0.75em 0;
    font-weight: bold;
    border-bottom: 1px solid var(--text-muted);
    padding-bottom: 0.3em;
  }

  .preview-content :global(h3) {
    font-size: 1.17em;
    margin: 0.83em 0;
    font-weight: bold;
  }

  .preview-content :global(h4) {
    font-size: 1em;
    margin: 1.12em 0;
    font-weight: bold;
  }

  .preview-content :global(h5) {
    font-size: 0.83em;
    margin: 1.5em 0;
    font-weight: bold;
  }

  .preview-content :global(h6) {
    font-size: 0.75em;
    margin: 1.67em 0;
    font-weight: bold;
  }

  .preview-content :global(p) {
    margin: 1em 0;
  }

  .preview-content :global(a) {
    color: var(--accent);
    text-decoration: none;
  }

  .preview-content :global(a:hover) {
    text-decoration: underline;
  }

  .preview-content :global(code) {
    background: var(--surface-1);
    padding: 0.2em 0.4em;
    border-radius: 3px;
    font-family: var(--font-mono);
    font-size: 0.9em;
  }

  .preview-content :global(pre) {
    background: var(--surface-1);
    padding: 1em;
    border-radius: 5px;
    overflow-x: auto;
    margin: 1em 0;
  }

  .preview-content :global(pre code) {
    background: none;
    padding: 0;
  }

  .preview-content :global(blockquote) {
    border-left: 4px solid var(--accent);
    padding-left: 1em;
    margin: 1em 0;
    color: var(--text-muted);
  }

  .preview-content :global(ul),
  .preview-content :global(ol) {
    margin: 1em 0;
    padding-left: 2em;
  }

  .preview-content :global(li) {
    margin: 0.5em 0;
  }

  .preview-content :global(table) {
    border-collapse: collapse;
    width: 100%;
    margin: 1em 0;
  }

  .preview-content :global(th),
  .preview-content :global(td) {
    border: 1px solid var(--text-muted);
    padding: 0.5em;
    text-align: left;
  }

  .preview-content :global(th) {
    background: var(--surface-1);
    font-weight: bold;
  }

  .preview-content :global(img) {
    max-width: 100%;
    height: auto;
    cursor: zoom-in;
  }

  .preview-content :global(img:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  /* リンク付き画像（a > img）は拡大しないためリンクのカーソルに戻す（#358 レビュー n2） */
  .preview-content :global(a img) {
    cursor: pointer;
  }

  .preview-content :global(hr) {
    border: none;
    border-top: 1px solid var(--text-muted);
    margin: 2em 0;
  }

  /* App.css のグローバル input/textarea/select/button ルールがプレビュー内に漏れるのを防ぐ */
  .preview-content :global(input),
  .preview-content :global(textarea),
  .preview-content :global(select) {
    width: auto;
    padding: 0;
    border: none;
    border-radius: 0;
    font-size: inherit;
    background: transparent;
    color: inherit;
  }

  .preview-content :global(input[type='checkbox']) {
    width: 18px;
    height: 18px;
    margin: 0 6px 0 0;
    vertical-align: middle;
    cursor: default;
  }

  .preview-content :global(button) {
    display: inline;
    padding: 0;
    border: none;
    border-radius: 0;
    background: transparent;
    color: inherit;
    font-weight: inherit;
    cursor: inherit;
  }

  /* 添付メディアの表示解決（#244） */
  .preview-content :global(video),
  .preview-content :global(audio) {
    max-width: 100%;
  }

  /* 解決中・取得失敗のプレースホルダ（media-resolve.ts が生成） */
  .preview-content :global(.media-placeholder) {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    max-width: 100%;
    padding: 4px 8px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface-1);
    color: var(--text-muted);
    font-size: 0.8125rem;
  }

  .preview-content :global(.media-placeholder-name) {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* 上の button リセットより後に書いてリトライ導線を有効化する */
  .preview-content :global(.media-placeholder-retry) {
    flex-shrink: 0;
    color: var(--accent);
    text-decoration: underline;
    cursor: pointer;
    font-size: inherit;
  }
</style>
