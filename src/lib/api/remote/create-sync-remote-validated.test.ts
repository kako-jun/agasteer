/**
 * 設定の検査（`validateSyncSettings`）を通った GitLab の設定なら、`createSyncRemote` は投げない（#384）。
 * 窓口の守り（パスかトークンが空なら `GitLabSettingsError`）は、上の層の検査をすり抜けたときだけ働く 1 段で、
 * 正しい設定で誤って働かないことを、本物の `getSyncTarget` で確かめる（URL の解釈と窓口のつなぎ目）。
 */
import { describe, expect, it } from 'vitest'
import { validateSyncSettings } from '../../sync/sync-target'
import { createSyncRemote, GitLabRemote } from '.'

/** 設計書 §3.1 の GitLab の行の代表（認識するもの） */
const GITLAB_INPUTS = [
  'https://gitlab.com/group/project',
  'https://gitlab.com/group/sub/project',
  'https://gitlab.com/a/b/c/d/project',
  'https://gitlab.com/group/sub/project.git',
  'https://gitlab.com/group/project/',
  'https://gitlab.com/group/project/-/tree/main',
  'https://gitlab.com/group/project/-/',
  'https://gitlab.com/group/project/tree/main',
  'https://gitlab.com/group/project?a=1#b',
  'gitlab.com/group/project',
  'http://GitLab.com/Group/Project',
]

describe('検査を通った GitLab の設定なら createSyncRemote は投げない', () => {
  it.each(GITLAB_INPUTS)('%s', (repoName) => {
    const settings = { repoName, token: '', gitlabToken: 'glpat-x' }
    expect(validateSyncSettings(settings)).toEqual({ valid: true })
    expect(() => createSyncRemote(settings)).not.toThrow()
    expect(createSyncRemote(settings)).toBeInstanceOf(GitLabRemote)
  })

  it.each(GITLAB_INPUTS)(
    '%s でも gitlabToken が空なら検査で止まる（窓口まで届かない）',
    (repoName) => {
      expect(validateSyncSettings({ repoName, token: 'ghp_x', gitlabToken: '' })).toEqual({
        valid: false,
        errorKey: 'github.tokenNotSet',
      })
    }
  )
})
