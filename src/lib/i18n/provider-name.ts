/**
 * 文言に差し込む同期先の表示名（#379・#360 PR 7、設計書 gitlab-design.md §3.4・§4.7）
 *
 * アプリ内の文言は `{provider}` に、ここの表示名（`GitHub` / `GitLab`）が入る。
 * 差し込みは `lib/i18n/index.ts` が `_` を包む 1 か所で、全メッセージに常に渡す
 * （呼び出し側が渡し忘れる余地は無い）。
 *
 * 同期先が決まっていない（URL 未入力・未認識）間は `GitHub` のまま。GitLab がまだ画面から
 * 使えない間（PR 12 まで）に、「GitHub か GitLab」のような両方を名指す文言や中立の見出しを
 * 出さないための扱い（GitHub の利用者に見える文字列を変えない）。PR 12 で中立の文言に切り替える。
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

/** 現在の同期先を文言に反映する（`null` は認識前＝GitHub と同じ） */
export function setI18nProvider(provider: SyncProvider | null): void {
  const next = providerDisplayName(provider)
  if (next === current) return
  current = next
  for (const run of [...subscribers]) run(next)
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
