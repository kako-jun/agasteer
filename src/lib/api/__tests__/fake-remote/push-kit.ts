/**
 * Push のテストの共通部品（#381 / #360 PR 9）。`push-parity.test.ts`（両形式のパリティ）と
 * `push-gitlab.test.ts`（GitLab の Push だけの規則）が使う。
 *
 * 同期先の判別の差し替え・ref 検証・診断の mock は、各テストファイルが `vi.mock` で持つ（`vi.mock` はファイルごとに巻き上げられる）。
 */
import { expect, vi } from 'vitest'
import type { Leaf, Note, Settings } from '../../../types'
import { pushAllWithTreeAPI } from '../../github'
import { FakeRemote, type RemoteOp } from './fake-remote'
import { createGitHubWire } from './github-wire'
import { createGitLabWire } from './gitlab-wire'

export const TOKEN = 'tok'
export const T0 = Date.UTC(2026, 0, 1)

export type Kind = 'github' | 'gitlab'

export interface Env {
  kind: Kind
  fake: FakeRemote
  settings: Settings
  calls: { method: string; url: string; body?: unknown; status: number | null }[]
}

export function makeEnv(kind: Kind): Env {
  const fake = new FakeRemote({ now: () => T0, tokens: [TOKEN] })
  if (kind === 'github') {
    const wire = createGitHubWire({ remote: fake, repo: 'owner/repo' })
    vi.stubGlobal('fetch', wire.fetch)
    return {
      kind,
      fake,
      settings: { repoName: 'owner/repo', token: TOKEN } as Settings,
      calls: wire.calls,
    }
  }
  const wire = createGitLabWire({ remote: fake, project: 'group/sub/project' })
  vi.stubGlobal('fetch', wire.fetch)
  return {
    kind,
    fake,
    settings: {
      repoName: 'https://gitlab.com/group/sub/project',
      token: '',
      gitlabToken: TOKEN,
    } as Settings,
    calls: wire.calls,
  }
}

/** 着地の操作（GitHub は先端の更新、GitLab は Commits API） */
export const landingOp = (kind: Kind): RemoteOp =>
  kind === 'github' ? 'updateRef' : 'commitActions'

// ---------------------------------------------------------------------------
// 手元の状態を組み立てる部品
// ---------------------------------------------------------------------------

export interface LocalState {
  notes: Note[]
  leaves: Leaf[]
  archiveNotes?: Note[]
  archiveLeaves?: Leaf[]
  isArchiveLoaded?: boolean
}

export const id = (s: string) => `00000000-0000-4000-8000-${s.padStart(12, '0')}` as Note['id']
export const note = (key: string, name: string, parent?: string, order = 0): Note => ({
  id: id(key),
  name,
  ...(parent ? { parentId: id(parent) } : {}),
  order,
})
export const leaf = (
  key: string,
  noteKey: string,
  title: string,
  content: string,
  order = 0
): Leaf => ({
  id: id(key),
  title,
  noteId: id(noteKey),
  content,
  updatedAt: T0,
  order,
})

export async function push(env: Env, state: LocalState) {
  return pushAllWithTreeAPI({
    leaves: state.leaves,
    notes: state.notes,
    settings: env.settings,
    archiveLeaves: state.archiveLeaves,
    archiveNotes: state.archiveNotes,
    isArchiveLoaded: state.isArchiveLoaded ?? false,
  })
}

/** 先端のファイル集合（path → blob SHA） */
export function fileSet(fake: FakeRemote): Record<string, string> {
  return Object.fromEntries([...fake.files()].map(([p, f]) => [p, f.sha]))
}

/** 同じ手順を両形式で流し、各手順のあとのファイル集合を返す */
export async function runBoth(
  steps: (LocalState | ((fake: FakeRemote) => void))[]
): Promise<Record<Kind, Record<string, string>[]>> {
  const out = { github: [], gitlab: [] } as Record<Kind, Record<string, string>[]>
  for (const kind of ['github', 'gitlab'] as const) {
    const env = makeEnv(kind)
    for (const step of steps) {
      if (typeof step === 'function') step(env.fake)
      else {
        const r = await push(env, step)
        expect(r.success, `${kind}: ${r.message} ${r.errorCode ?? ''}`).toBe(true)
      }
      out[kind].push(fileSet(env.fake))
    }
    vi.unstubAllGlobals()
  }
  return out
}

export const N1 = note('1', 'Work')
export const N2 = note('2', 'Home', undefined, 1)
export const base: LocalState = {
  notes: [N1, N2],
  leaves: [leaf('11', '1', 'todo', '# todo\n- a\n'), leaf('12', '2', 'memo', 'hello\n')],
}
