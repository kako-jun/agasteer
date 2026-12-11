import { defineConfig } from 'vitest/config'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { githubMissingMessage, missingGithubEnv } from './tests/contract/env'

// 実行前に環境変数を確かめる。無ければここで明確なエラーにして失敗させる（skip しない）
const missing = missingGithubEnv()
if (missing.length > 0) {
  // スタックトレースを出さず、メッセージだけで終わる
  console.error(githubMissingMessage(missing))
  process.exit(1)
}

/**
 * 実機の契約テスト専用の設定（#376 / 設計書 §4.3）。
 * `npm run test:contract` だけがこれを使う。通常の `npm test`（vite.config.ts）は
 * `*.contract.ts` を拾わない（拡張子が .test.ts ではない）ので、CI には入らない。
 * トークンの環境変数が無ければ、この設定の読み込みが明確なエラーで失敗させる（skip しない）。
 */
export default defineConfig({
  define: {
    __BUILD_DATE__: JSON.stringify(new Date().toISOString().split('T')[0]),
  },
  plugins: [svelte()],
  test: {
    include: ['tests/contract/**/*.contract.ts'],
    // 同じリポ・ブランチを触るので直列
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
})
