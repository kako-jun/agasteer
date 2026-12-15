// @vitest-environment jsdom
/**
 * Push の段階 4（`metadata.json` の blob 読み）の削減（#426 A・B）と、直列への差し戻し（#433）。
 *
 * テスト観点:
 * | 観点 | 状態 | 期待 |
 * |---|---|---|
 * | A | アーカイブ未ロード・リモートに archive/metadata.json あり | archive の blob を読まない（blob 読みは home の 1 件）。tree・コミットは変わらない |
 * | A | アーカイブ未ロード・リモートに archive が無い | blob 読みは home の 1 件。成功 |
 * | B | ロード済み | blob 読みは 2 件で、直列（home の応答のあとに archive の要求）。#433 で並列から戻した |
 * | B | ロード済み・home の読みが失敗 | home のエラー（E-1009）が返る。archive は読まれない。unhandled rejection が出ない |
 * | B | ロード済み・archive の読みが失敗 | 握りつぶされ、Push は成功する |
 * | B | ロード済み・両方成功 | Push が成功し、archive の変更が検出される |
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../diagnostics/ref-verify', () => ({ recordRefVerification: vi.fn(async () => {}) }))
vi.mock('../../../diagnostics/record', () => ({ recordDiag: vi.fn() }))

import { type Env, makeEnv, push, note, leaf, base, type LocalState } from './push-kit'

afterEach(() => {
  vi.unstubAllGlobals()
})

const A1 = note('21', 'Old')
const archived: LocalState = {
  ...base,
  isArchiveLoaded: true,
  archiveNotes: [A1],
  archiveLeaves: [leaf('31', '21', 'old', 'old text\n')],
}
const editedHome: LocalState = {
  ...base,
  leaves: [leaf('11', '1', 'todo', '# todo\n- changed\n'), base.leaves[1]],
}

const blobCalls = (env: Env) =>
  env.calls.filter((c) => c.method === 'GET' && /\/git\/blobs\/[0-9a-f]+$/.test(c.url))

async function prepared(): Promise<Env> {
  const env = makeEnv('github')
  const r = await push(env, archived)
  expect(r.success).toBe(true)
  env.calls.length = 0
  return env
}

describe('Push の archive/metadata.json の読み（#426）', () => {
  it('A: アーカイブ未ロードなら、archive の blob を読まない（home の 1 件だけ）', async () => {
    const env = await prepared()
    const archiveSha = env.fake.files().get('.agasteer/archive/metadata.json')!.sha
    const r = await push(env, { ...editedHome, isArchiveLoaded: false })
    expect(r.success).toBe(true)
    const blobs = blobCalls(env)
    expect(blobs).toHaveLength(1)
    expect(blobs.some((c) => c.url.endsWith(archiveSha))).toBe(false)
    // 未ロードのときは、アーカイブのファイルが残る
    expect(env.fake.files().has('.agasteer/archive/metadata.json')).toBe(true)
    expect(env.fake.files().has('.agasteer/archive/Old/.gitkeep')).toBe(true)
  })

  it('A: 未ロードの結果（先端のファイル集合）は、ロード済みで同じ編集をしたときと同じ', async () => {
    // fetch はグローバルに差し込むので、環境は 1 つずつ使う
    const files = (e: Env) => Object.fromEntries([...e.fake.files()].map(([p, f]) => [p, f.sha]))
    const a = await prepared()
    await push(a, { ...editedHome, isArchiveLoaded: false })
    const filesA = files(a)
    const b = await prepared()
    await push(b, {
      ...editedHome,
      isArchiveLoaded: true,
      archiveNotes: archived.archiveNotes,
      archiveLeaves: archived.archiveLeaves,
    })
    expect(files(b)).toEqual(filesA)
  })

  it('A: アーカイブ未ロードで、リモートに archive が無い', async () => {
    const env = makeEnv('github')
    expect((await push(env, base)).success).toBe(true)
    env.calls.length = 0
    expect((await push(env, editedHome)).success).toBe(true)
    expect(blobCalls(env)).toHaveLength(1)
  })

  it('B: ロード済みなら 2 件を直列に読む（home の応答が返るまで archive を要求しない）', async () => {
    const env = await prepared()
    const files = env.fake.files()
    const homeSha = files.get('.agasteer/notes/metadata.json')!.sha
    const archiveSha = files.get('.agasteer/archive/metadata.json')!.sha
    const r = await push(env, {
      ...editedHome,
      isArchiveLoaded: true,
      archiveNotes: archived.archiveNotes,
      archiveLeaves: archived.archiveLeaves,
    })
    expect(r.success).toBe(true)
    const blobs = blobCalls(env)
    expect(blobs.map((c) => c.url.split('/').pop())).toEqual([homeSha, archiveSha])
    expect(env.calls.indexOf(blobs[0])).toBeLessThan(env.calls.indexOf(blobs[1]))
  })

  it('B: home の blob が無応答のあいだ、archive の blob は要求されない（同時詰まりが無い）', async () => {
    const env = await prepared()
    const archiveSha = env.fake.files().get('.agasteer/archive/metadata.json')!.sha
    const stall = env.fake.stallNext('getBlob', 1)
    const p = push(env, {
      ...editedHome,
      isArchiveLoaded: true,
      archiveNotes: archived.archiveNotes,
      archiveLeaves: archived.archiveLeaves,
    })
    await stall.arrived(1)
    await new Promise((res) => setTimeout(res, 30))
    expect(blobCalls(env).some((c) => c.url.endsWith(archiveSha))).toBe(false)
    stall.releaseAll()
    expect((await p).success).toBe(true)
    expect(blobCalls(env)).toHaveLength(2)
  })

  it('B: home の読みが失敗 → E-1009。archive 側で unhandled rejection が出ない', async () => {
    const env = await prepared()
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown) => unhandled.push(e)
    process.on('unhandledRejection', onUnhandled)
    try {
      env.fake.failNext('getBlob', 500) // 最初の getBlob ＝ home
      env.fake.dropResponse('getBlob', 'reject') // 直列なので archive は読まれない
      const r = await push(env, {
        ...editedHome,
        isArchiveLoaded: true,
        archiveNotes: archived.archiveNotes,
        archiveLeaves: archived.archiveLeaves,
      })
      expect(r).toMatchObject({ success: false, errorCode: 'E-1009' })
      expect(blobCalls(env)).toHaveLength(1)
      await new Promise((res) => setTimeout(res, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('B: archive の読みが失敗しても握りつぶされ、Push は成功する', async () => {
    const env = await prepared()
    let n = 0
    env.fake.onBefore('getBlob', () => {
      if (++n === 2) env.fake.failNext('getBlob', 500)
    })
    const r = await push(env, {
      ...editedHome,
      isArchiveLoaded: true,
      archiveNotes: archived.archiveNotes,
      archiveLeaves: archived.archiveLeaves,
    })
    expect(r.success).toBe(true)
  })

  it('B: 両方成功し、archive 側だけの変更も検出されて Push される', async () => {
    const env = await prepared()
    const before = env.fake.headOf('main')
    const r = await push(env, {
      ...base,
      isArchiveLoaded: true,
      archiveNotes: [A1],
      archiveLeaves: [leaf('31', '21', 'old', 'changed in archive\n')],
    })
    expect(r.success).toBe(true)
    expect(r.message).not.toBe('github.noChanges')
    expect(env.fake.headOf('main')).not.toBe(before)
  })
})
