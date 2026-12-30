// @vitest-environment jsdom
/**
 * 読みの互換 R1（#378・設計書 §1.9・§2.3・§3.2）: 保存値が URL になっても、手元の保存キーは変わらない
 *
 * 保存値（`settings.repoName`）が `owner/repo` でも URL でも、byRepo の添え字・IndexedDB 名・
 * 基準コミットの記録先は同じ（今のキー＝`owner/repo` を入力の大文字小文字のまま）。
 * 認識できない値のキーは生の値（今の手元のデータに届く）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'

type Storage = typeof import('./storage')

const X = 'x'.repeat(40)
const Y = 'y'.repeat(40)
const note = { id: 'n1', name: 'Work', order: 0 }

function seed(repoName: string, byRepoKey: string): void {
  localStorage.setItem(
    'agasteer',
    JSON.stringify({
      settings: { repoName, token: '' },
      globalState: {},
      byRepo: { [byRepoKey]: { isDirty: true, lastKnownCommitSha: X, pulledGen: 1 } },
    })
  )
}

const byRepo = () =>
  JSON.parse(localStorage.getItem('agasteer') ?? '{}').byRepo as Record<string, any>

let opened: Storage[] = []
async function fresh(): Promise<Storage> {
  vi.resetModules()
  const s = await import('./storage')
  opened.push(s)
  return s
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.spyOn(console, 'error').mockImplementation(() => {})
  opened = []
})
afterEach(() => {
  for (const s of opened) s.closeCurrentRepoDb()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const FORMS = [
  'Owner/Repo',
  'https://github.com/Owner/Repo',
  'http://GitHub.com/Owner/Repo.git/',
  'github.com/Owner/Repo?tab=readme',
]

describe.each(FORMS)('保存値 %s', (value) => {
  it('currentRepoKey・手元のデータは、旧形式（Owner/Repo）のときと同じキーを指す', async () => {
    seed(value, 'Owner/Repo')
    const s = await fresh()
    expect(s.currentRepoKey()).toBe('Owner/Repo')
    // 手元の未 Push の変更・最後に同期したコミットが見える（見えないと T38 で「一度も同期していない」扱いになる）
    expect(s.getPersistedDirtyFlag()).toBe(true)
    expect(s.getPersistedCommitSha()).toBe(X)
  })

  it('書き込みも同じ添え字（URL の名前の添え字を作らない）', async () => {
    seed(value, 'Owner/Repo')
    const s = await fresh()
    s.setPersistedDirtyFlag(false)
    s.setPersistedCommitSha(Y)
    expect(Object.keys(byRepo())).toEqual(['Owner/Repo'])
    expect(byRepo()['Owner/Repo']).toMatchObject({ isDirty: false, lastKnownCommitSha: Y })
  })

  it('IndexedDB の名前は agasteer/db/Owner__Repo', async () => {
    seed(value, 'Owner/Repo')
    const s = await fresh()
    const db = await s.getCurrentDb()
    expect(db.name).toBe('agasteer/db/Owner__Repo')
  })

  it('キャッシュの保存に成功したら基準コミットを記録する（記録されないと Push が止まり続ける）', async () => {
    seed(value, 'Owner/Repo')
    const s = await fresh()
    s.setCacheCommitShaSource(() => Y)
    await s.setCurrentRepo(s.currentRepoKey()!)
    await s.saveNotes([note])
    expect(byRepo()['Owner/Repo'].lastKnownCommitSha).toBe(Y)
    expect(Object.keys(byRepo())).toEqual(['Owner/Repo'])
  })

  it('キャッシュの記録（欠けうる・Pull 済み）も同じ添え字から読める', async () => {
    seed(value, 'Owner/Repo')
    const s = await fresh()
    expect(s.getPersistedCacheState(s.currentRepoKey())).toEqual({
      pulledOnce: expect.any(Boolean),
      cacheBroken: false,
    })
    s.setPersistedCacheBroken(s.currentRepoKey(), true)
    expect(s.getPersistedCacheState(s.currentRepoKey()).cacheBroken).toBe(true)
    expect(byRepo()['Owner/Repo'].cacheBroken).toBe(true)
  })
})

describe('認識できない保存値のキーは生の値', () => {
  it.each(['owner/repo/', 'owner/repo.git', 'a/b/c', 'noslash'])('%s', async (value) => {
    seed(value, value)
    const s = await fresh()
    expect(s.currentRepoKey()).toBe(value)
    expect(s.getPersistedDirtyFlag()).toBe(true)
    s.setPersistedDirtyFlag(false)
    expect(Object.keys(byRepo())).toEqual([value])
  })

  it('未設定は null', async () => {
    seed('', 'x')
    const s = await fresh()
    expect(s.currentRepoKey()).toBeNull()
  })
})

describe('設定の保存でキーのキャッシュが追従する', () => {
  it('saveSettings で保存値を URL に変えても、キーは同じ', async () => {
    seed('owner/repo', 'owner/repo')
    const s = await fresh()
    expect(s.currentRepoKey()).toBe('owner/repo')
    const settings = await s.loadSettings()
    s.saveSettings({ ...settings, repoName: 'https://github.com/owner/repo' })
    expect(s.currentRepoKey()).toBe('owner/repo')
    s.saveSettings({ ...settings, repoName: 'https://github.com/owner/other' })
    expect(s.currentRepoKey()).toBe('owner/other')
  })
})

describe('gitlabToken の保存（#378 §3.2）: token と同じ扱い', () => {
  async function waitEncrypted(fields: string[]): Promise<void> {
    // 暗号化（PBKDF2 100,000 iterations）が終わるまで「状態」で待つ（#451）。
    // 固定時間で待つと高負荷時に暗号化が間に合わず、後段のアサーションが
    // 古い暗号文を復号した値で失敗する。対象フィールド全部に暗号文が
    // 入るまで待つ（先に書かれる値は空文字・既存の暗号文）。
    await vi.waitFor(
      () => {
        const st = JSON.parse(localStorage.getItem('agasteer') ?? '{}').settings ?? {}
        for (const f of fields) {
          expect(typeof st[f]).toBe('string')
          expect(st[f]).not.toBe('')
        }
      },
      { timeout: 10000, interval: 20 }
    )
  }

  it('平文を localStorage に置かず、読み込みで復号して戻る（両方のトークン）', async () => {
    const s = await fresh()
    const base = await s.loadSettings()
    s.saveSettings({ ...base, token: 'ghp_PLAIN', gitlabToken: 'glpat-PLAIN', repoName: 'o/r' })
    // 暗号化が終わるまでの間も、平文は置かない
    expect(localStorage.getItem('agasteer')).not.toContain('ghp_PLAIN')
    expect(localStorage.getItem('agasteer')).not.toContain('glpat-PLAIN')
    await waitEncrypted(['token', 'gitlabToken'])
    const raw = localStorage.getItem('agasteer') ?? ''
    expect(raw).not.toContain('ghp_PLAIN')
    expect(raw).not.toContain('glpat-PLAIN')
    const loaded = await s.loadSettings()
    expect(loaded.token).toBe('ghp_PLAIN')
    expect(loaded.gitlabToken).toBe('glpat-PLAIN')
  }, 20000)

  it('暗号化が終わるまで、既存の暗号文を空文字で上書きしない（#208 のレース対策）', async () => {
    const s = await fresh()
    const base = await s.loadSettings()
    s.saveSettings({ ...base, token: 'ghp_ONE', gitlabToken: 'glpat-ONE', repoName: 'o/r' })
    await waitEncrypted(['token', 'gitlabToken'])
    const before = JSON.parse(localStorage.getItem('agasteer')!).settings
    // GitLab のトークンだけ変える。GitHub のトークンは暗号文のまま保持される
    const loaded = await s.loadSettings()
    s.saveSettings({ ...loaded, gitlabToken: 'glpat-TWO' })
    const mid = JSON.parse(localStorage.getItem('agasteer')!).settings
    expect(mid.token).toBe(before.token)
    expect(mid.gitlabToken).toBe(before.gitlabToken) // 暗号化が終わるまでは、前の暗号文のまま
    // 固定の 300ms 待ちは高負荷時に暗号化（PBKDF2 100,000 iterations ×2件並行）が
    // 間に合わず flaky になるため、復号した平文が両フィールドとも期待値に
    // 揃うまで「状態」で待つ（#451）
    await vi.waitFor(
      async () => {
        const after = await s.loadSettings()
        expect(after.token).toBe('ghp_ONE')
        expect(after.gitlabToken).toBe('glpat-TWO')
      },
      { timeout: 10000, interval: 50 }
    )
  }, 30000)

  it('GitHub だけの設定は、gitlabToken のキーを保存に増やさない', async () => {
    const s = await fresh()
    const base = await s.loadSettings()
    s.saveSettings({ ...base, token: 'ghp_PLAIN', repoName: 'o/r' })
    await waitEncrypted(['token'])
    const st = JSON.parse(localStorage.getItem('agasteer')!).settings
    expect('gitlabToken' in st).toBe(false)
  }, 20000)
})
