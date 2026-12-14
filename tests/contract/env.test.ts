import { afterEach, describe, expect, it, vi } from 'vitest'
import { contractMissingMessage, missingContractEnv } from './env'

// 契約テストの環境変数の検査（#385）。値（トークン）をエラー文に出さないことも確かめる。
const ALL = {
  AGASTEER_CONTRACT_GITHUB_TOKEN: 'gh-secret-value',
  AGASTEER_CONTRACT_GITHUB_REPO: 'o/r',
  AGASTEER_CONTRACT_ALLOW_REPO: 'o/r',
  AGASTEER_CONTRACT_GITLAB_TOKEN: 'gl-secret-value',
  AGASTEER_CONTRACT_GITLAB_PROJECT: 'g/sub/p',
  AGASTEER_CONTRACT_ALLOW_PROJECT: 'g/sub/p',
}

function setEnv(values: Partial<typeof ALL>): void {
  for (const k of Object.keys(ALL)) vi.stubEnv(k, values[k as keyof typeof ALL] ?? '')
}

describe('missingContractEnv（GitHub と GitLab の両方が必須）', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('全部あれば空', () => {
    setEnv(ALL)
    expect(missingContractEnv()).toEqual([])
  })

  it('何も無ければ、両方の変数を挙げる（許可の変数は、対象が無いときは挙げない）', () => {
    setEnv({})
    expect(missingContractEnv()).toEqual([
      'AGASTEER_CONTRACT_GITHUB_TOKEN',
      'AGASTEER_CONTRACT_GITHUB_REPO',
      'AGASTEER_CONTRACT_GITLAB_TOKEN',
      'AGASTEER_CONTRACT_GITLAB_PROJECT',
    ])
  })

  it('GitLab だけ欠けていても失敗にする（片方だけでは流さない）', () => {
    setEnv({ ...ALL, AGASTEER_CONTRACT_GITLAB_TOKEN: '' })
    expect(missingContractEnv()).toEqual(['AGASTEER_CONTRACT_GITLAB_TOKEN'])
  })

  it('許可のプロジェクトが対象と完全一致しなければ失敗（大文字小文字・前方一致も不可）', () => {
    for (const allow of ['', 'g/sub', 'G/sub/p', 'g/sub/p2']) {
      setEnv({ ...ALL, AGASTEER_CONTRACT_ALLOW_PROJECT: allow })
      expect(missingContractEnv()).toEqual(['AGASTEER_CONTRACT_ALLOW_PROJECT'])
    }
  })

  it('エラー文は変数名だけで、値を含まない', () => {
    setEnv({ ...ALL, AGASTEER_CONTRACT_ALLOW_REPO: 'x/y', AGASTEER_CONTRACT_ALLOW_PROJECT: 'x' })
    const message = contractMissingMessage(missingContractEnv())
    expect(message).toContain('AGASTEER_CONTRACT_ALLOW_REPO')
    expect(message).toContain('AGASTEER_CONTRACT_ALLOW_PROJECT')
    expect(message).not.toContain('secret-value')
    expect(message).not.toContain('g/sub/p')
  })
})
