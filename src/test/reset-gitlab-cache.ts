/**
 * 全テスト共通: GitLab のプロジェクト情報キャッシュ（モジュール単位・#423）が、テストをまたいで漏れないようにする。
 * キャッシュが残ると、同じプロジェクト・トークンを使う別のテストの通信回数（通信ゴールデン）が変わってしまう。
 * 依存の無い `gitlab-project-cache` だけを読む（窓口を読むと各テストの `vi.mock` より先に本物が読まれる）。
 */
import { beforeEach } from 'vitest'
import { clearGitLabProjectCache } from '../lib/api/remote/gitlab-project-cache'

beforeEach(() => {
  clearGitLabProjectCache()
})
