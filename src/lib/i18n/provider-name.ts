/**
 * 文言に差し込む同期先の表示名（#379・#360 PR 7、設計書 gitlab-design.md §3.4・§4.7）
 *
 * アプリ内の文言は `{provider}` に、ここの表示名（`GitHub` / `GitLab`）が入る。
 * 差し込みは `lib/i18n/index.ts` が `_` を包む 1 か所で、全メッセージに常に渡す
 * （呼び出し側が渡し忘れる余地は無い）。
 *
 * 同期先が決まっていない（URL 未入力・未認識）間の表示名は `GitHub` のまま（GitHub の利用者に見える
 * 文字列を変えない）。認識前に中立の文言を出す箇所（設定の見出し。§3.3・#384）は、表示名でなく
 * 同期先そのもの（`syncProvider`。認識前は null）を見て、中立のキーに切り替える。
 * Push/Pull のアイコンの出し分け（§3.5）も `syncProvider` を見る（ボタンが URL を自分で解釈しない）。
 *
 * `svelte/store` を import しない（`svelte/store` の `get` だけを差し替えるテストがあるため。
 * ストアの契約 `subscribe(run)` は手で満たす）。
 */
import type { SyncProvider } from '../sync/sync-target'

export type ProviderDisplayName = 'GitHub' | 'GitLab'

/** 同期先 → 表示名。商標の表記を含め、文言に出る綴りはここだけに置く */
export function providerDisplayName(provider: SyncProvider | null): ProviderDisplayName {
  return provider === 'gitlab' ? 'GitLab' : 'GitHub'
}

let current: ProviderDisplayName = 'GitHub'
const subscribers = new Set<(name: ProviderDisplayName) => void>()

let currentProvider: SyncProvider | null = null
const providerSubscribers = new Set<(provider: SyncProvider | null) => void>()

/**
 * 現在の同期先を文言とアイコンに反映する（文言の表示名は、`null`＝認識前も GitHub と同じ）。
 * 呼ぶのは `app-state` の `$effect`（設定のリポジトリ欄から決まる同期先が変わるたび）
 */
export function setI18nProvider(provider: SyncProvider | null): void {
  if (provider !== currentProvider) {
    currentProvider = provider
    for (const run of [...providerSubscribers]) run(provider)
  }
  const next = providerDisplayName(provider)
  if (next === current) return
  current = next
  for (const run of [...subscribers]) run(next)
}

/** 現在の同期先（認識前は null）の読み取り専用ストア。アイコンの出し分けに使う（#384・§3.5） */
export const syncProvider = {
  subscribe(run: (provider: SyncProvider | null) => void): () => void {
    providerSubscribers.add(run)
    run(currentProvider)
    return () => {
      providerSubscribers.delete(run)
    }
  },
}

/** Svelte のストアの契約（`subscribe`）だけを満たす読み取り専用ストア */
export const providerName = {
  subscribe(run: (name: ProviderDisplayName) => void): () => void {
    subscribers.add(run)
    run(current)
    return () => {
      subscribers.delete(run)
    }
  },
}
