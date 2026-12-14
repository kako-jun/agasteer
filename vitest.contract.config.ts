import { defineConfig } from 'vitest/config'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { contractMissingMessage, missingContractEnv } from './tests/contract/env'

// 実行前に環境変数を確かめる。GitHub・GitLab のどちらかでも欠けていれば、ここで足りない変数を全部挙げて失敗させる
// （skip しない。ネットワークには出ない）
const missing = missingContractEnv()
if (missing.length > 0) throw new Error(contractMissingMessage(missing))

/**
 * 実機の契約テスト専用の設定（#376・#385 / 設計書 §4.3）。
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
    // 同じリポ・ブランチを触るので直列（ファイルの中の GitHub・GitLab も順に流れる）
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
})
