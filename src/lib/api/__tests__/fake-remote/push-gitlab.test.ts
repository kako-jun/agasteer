// @vitest-environment jsdom
/**
 * GitLab の Push だけの規則（#381 / #360 PR 9）。`pushAllWithTreeAPI` を GitLab 形式（`GitLabWire`）で流し、
 * 送る形・照合値（metadata.json の `last_commit_id`）・送る直前の読み直し・親の確認・失敗の E コードと診断、
 * 偽リモートの Commits API が実測（C4・C10・C20・C22）どおりに振る舞うことを固定する（設計書 §1.2・§4.9）。
 * 両形式のパリティは `push-parity.test.ts`、共通部品は `push-kit.ts`。
 *
 * 同期先の判別（`getSyncTarget`・`validateSyncSettings`）だけを GitLab を認識する版に差し替える（PR 12a からは本物も認識する。差し替えは残している）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// 同期先の判別だけ GitLab を認識する版に差し替える（工場は push-kit-mocks.ts。巻き上げのため動的 import）
vi.mock('../../../sync/sync-target', async (importOriginal) =>
  (await import('./push-kit-mocks')).gitlabAwareSyncTarget(importOriginal)
)
// ref 検証（記録専用。GitLab 版は ref-verify.test.ts）は通信を増やすので止め、呼ばれたかだけ見る
const refVerify = vi.hoisted(() => ({ fn: vi.fn(async () => {}) }))
vi.mock('../../../diagnostics/ref-verify', () => ({ recordRefVerification: refVerify.fn }))
const diag = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock('../../../diagnostics/record', () => ({ recordDiag: diag.fn }))

import { FakeRemote } from './fake-remote'
import { createGitLabWire } from './gitlab-wire'
import {
  TOKEN,
  T0,
  type Env,
  makeEnv,
  type LocalState,
  note,
  leaf,
  push,
  fileSet,
  N1,
  base,
} from './push-kit'

afterEach(() => {
  vi.unstubAllGlobals()
  refVerify.fn.mockClear()
  diag.fn.mockClear()
})

// ---------------------------------------------------------------------------
// 3. GitLab だけの規則（送信の形・読み直し・last_commit_id・親の確認・失敗の写像）
// ---------------------------------------------------------------------------

describe('GitLab の Push だけの規則', () => {
  let env: Env
  beforeEach(() => {
    env = makeEnv('gitlab')
  })
  const P = 'https://gitlab.com/api/v4/projects/group%2Fsub%2Fproject'
  const commitsCalls = () => env.calls.filter((c) => c.method === 'POST')

  it('空のリポジトリ: 初期コミットを作らず、ルートの .gitkeep を含む 1 コミット（親なし）', async () => {
    const r = await push(env, base)
    expect(r.success).toBe(true)
    expect(env.fake.history()).toHaveLength(1)
    expect(env.fake.getCommit(env.fake.headOf()!).parents).toEqual([])
    expect(r.parentSha).toBeUndefined()
    // 読むのはプロジェクト・ブランチ（404 → 空）・送る直前の読み直しだけ。tree は読まない。
    // ブランチ 404 のたびにプロジェクトを読み直す（手元の「空」は信用しない。他端末の最初の Push を見落とさない。§4.8）
    expect(env.calls.map((c) => `${c.method} ${c.url.replace(P, '')}`)).toEqual([
      'GET ',
      'GET /repository/branches/main',
      'GET ',
      'GET /repository/branches/main',
      'GET ',
      'POST /repository/commits',
    ])
  })

  it('空のリポジトリ: 送る直前に他端末の最初の Push が着地していたら、送らずに raced', async () => {
    let n = 0
    env.fake.onBefore('getRef', () => {
      if (++n === 2) env.fake.seed([{ '.agasteer/notes/x.md': 'other\n' }])
    })
    const r = await push(env, base)
    expect(r).toMatchObject({ success: false, errorCode: 'E-1016', raced: true })
    expect(r.parentSha).toBeUndefined()
    expect(commitsCalls()).toHaveLength(0)
    expect(Object.keys(fileSet(env.fake))).toEqual(['.agasteer/notes/x.md'])
  })

  it('送る形: branch・commit_message・actions だけ（force・start_sha・作者なし）。metadata.json の update にだけ last_commit_id', async () => {
    await push(env, base)
    const h0 = env.fake.headOf()!
    env.calls.length = 0
    await push(env, {
      notes: base.notes,
      leaves: [leaf('11', '1', 'todo', 'v2\n'), leaf('15', '2', 'added', 'a\n', 2)],
    })
    const [post] = commitsCalls()
    const body = post.body as { branch: string; commit_message: string; actions: any[] }
    expect(Object.keys(body).sort()).toEqual(['actions', 'branch', 'commit_message'])
    expect(body.branch).toBe('main')
    expect(body.commit_message).toBe('Agasteer pushed notes')
    expect(body.actions.map((a) => `${a.action} ${a.file_path}`)).toEqual([
      'delete .agasteer/notes/Home/memo.md',
      'update .agasteer/notes/Work/todo.md',
      'update .agasteer/notes/metadata.json',
      'create .agasteer/notes/Home/added.md',
    ])
    const withGuard = body.actions.filter((a) => 'last_commit_id' in a)
    expect(withGuard).toEqual([
      expect.objectContaining({
        file_path: '.agasteer/notes/metadata.json',
        last_commit_id: h0,
      }),
    ])
    // last_commit_id は H0 を ref に読む（ブランチ名でなく）
    const meta = env.calls.find((c) => c.url.includes('/repository/files/'))!
    expect(meta.url).toBe(`${P}/repository/files/.agasteer%2Fnotes%2Fmetadata.json?ref=${h0}`)
  })

  it('送る直前の読み直しで先端が動いていたら、送らずに raced（headMoved）', async () => {
    await push(env, base)
    const h0 = env.fake.headOf()
    let n = 0
    env.fake.onBefore('getRef', () => {
      if (++n === 2) env.fake.putFile('README.md', new TextEncoder().encode('x'), 'other')
    })
    env.calls.length = 0
    const r = await push(env, { notes: base.notes, leaves: [base.leaves[0]] })
    expect(r).toMatchObject({ success: false, errorCode: 'E-1016', raced: true, parentSha: h0 })
    expect(r.httpStatus).toBeUndefined()
    expect(commitsCalls()).toHaveLength(0)
    expect(env.fake.opCounts.get('commitActions')).toBe(1) // 最初の Push のぶんだけ
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', { reason: 'head-moved' })
  })

  it('読み直しから送信までに他端末の Push が着地（metadata.json を更新）→ 400 file-changed → raced。他端末の編集を上書きしない', async () => {
    await push(env, base)
    const h0 = env.fake.headOf()!
    env.fake.onBefore('commitActions', () => {
      if (env.fake.headOf() !== h0) return
      env.fake.seed([
        {
          ...Object.fromEntries(
            [...env.fake.files()].map(([p]) => [p, env.fake.fileText(p) ?? ''])
          ),
          '.agasteer/notes/Work/todo.md': 'from the other device\n',
          '.agasteer/notes/metadata.json': '{"version":1,"notes":{},"leaves":{},"pushCount":9}',
        },
      ])
    })
    const r = await push(env, { notes: base.notes, leaves: [leaf('11', '1', 'todo', 'mine\n')] })
    expect(r).toMatchObject({
      success: false,
      message: 'github.pushRaced',
      errorCode: 'E-1016',
      httpStatus: 400,
      raced: true,
      parentSha: h0,
    })
    expect(env.fake.fileText('.agasteer/notes/Work/todo.md')).toBe('from the other device\n')
    expect(commitsCalls()[commitsCalls().length - 1].status).toBe(400)
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', {
      httpStatus: 400,
      reason: 'file-changed',
    })
  })

  it('読み直しから送信までに、metadata.json を触らないコミットが着地 → 201 でも親が H0 でないので成功扱いにしない（raced）', async () => {
    await push(env, base)
    const h0 = env.fake.headOf()!
    env.fake.onBefore('commitActions', () => {
      if (env.fake.headOf() === h0) {
        env.fake.putFile('README.md', new TextEncoder().encode('web edit\n'), 'web')
      }
    })
    const r = await push(env, { notes: base.notes, leaves: [base.leaves[0]] })
    expect(r).toMatchObject({
      success: false,
      message: 'github.pushRaced',
      errorCode: 'E-1016',
      raced: true,
      parentSha: h0,
    })
    expect(r.httpStatus).toBeUndefined()
    expect(r.commitSha).toBeUndefined()
    // コミット自体は他端末のコミットの上に載った（次の stale 判定が検出して比較に回す）
    const head = env.fake.headOf()!
    expect(env.fake.getCommit(head).parents[0]).not.toBe(h0)
    expect(env.fake.fileText('README.md')).toBe('web edit\n')
    expect(refVerify.fn).toHaveBeenCalledTimes(1) // 最初の Push のぶんだけ
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', {
      httpStatus: 201,
      reason: 'parent-moved',
    })
  })

  it.each([
    [
      '保護ブランチ（403）',
      403,
      'You are not allowed to push into this branch',
      'E-1016',
      'github.protectedBranch',
    ],
    [
      '保護ブランチ（400）',
      400,
      'You are not allowed to force push code to a protected branch on this project.',
      'E-1016',
      'github.protectedBranch',
    ],
    ['500', 500, 'Internal Server Error', 'E-1014', 'github.commitCreateFailed'],
    [
      '400（その他）',
      400,
      '13:writing tree writing tree: exit status 128.',
      'E-1014',
      'github.commitCreateFailed',
    ],
  ])('%s → %s', async (_n, status, message, code, key) => {
    await push(env, base)
    env.fake.failNext('commitActions', status, message)
    const r = await push(env, { notes: base.notes, leaves: [base.leaves[0]] })
    expect(r).toMatchObject({ success: false, errorCode: code, message: key, httpStatus: status })
    expect(r.raced).toBeUndefined()
  })

  it('429 はレート制限（E-1013）', async () => {
    await push(env, base)
    env.fake.rateLimit('commitActions')
    const r = await push(env, { notes: base.notes, leaves: [base.leaves[0]] })
    expect(r).toMatchObject({
      success: false,
      message: 'github.rateLimited',
      errorCode: 'E-1013',
      httpStatus: 429,
      rateLimitInfo: { isRateLimited: true, remainingSeconds: 60 },
    })
  })

  it('last_commit_id を読めなければ送らない（窓を開けたまま送らない）', async () => {
    await push(env, base)
    env.fake.failNext('getContents', 500)
    const r = await push(env, { notes: base.notes, leaves: [base.leaves[0]] })
    expect(r).toMatchObject({ success: false, errorCode: 'E-1014', httpStatus: 500 })
    expect(env.fake.opCounts.get('commitActions')).toBe(1) // 最初の Push のぶんだけ
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', { httpStatus: 500, reason: 'other' })
  })

  it('送る直前の読み直しが失敗したら送らない（先端の読み取りの失敗＝ E-1005。§1.3）', async () => {
    await push(env, base)
    let n = 0
    env.fake.onBefore('getRef', () => {
      if (++n === 2) env.fake.failNext('getRef', 503)
    })
    const r = await push(env, { notes: base.notes, leaves: [base.leaves[0]] })
    expect(r).toMatchObject({
      success: false,
      message: 'github.branchFetchFailed',
      errorCode: 'E-1005',
      httpStatus: 503,
    })
    expect(r.raced).toBeUndefined()
    expect(env.fake.opCounts.get('commitActions')).toBe(1)
  })

  it('送る直前の読み直しが 429 ならレート制限（E-1003。HEAD の取得と同じ）', async () => {
    await push(env, base)
    let n = 0
    env.fake.onBefore('getRef', () => {
      if (++n === 2) env.fake.rateLimit('getRef')
    })
    const r = await push(env, { notes: base.notes, leaves: [base.leaves[0]] })
    expect(r).toMatchObject({
      success: false,
      message: 'github.rateLimited',
      errorCode: 'E-1003',
      httpStatus: 429,
    })
    expect(env.fake.opCounts.get('commitActions')).toBe(1)
  })

  it("読み直しから送信までに、Web の編集が同じノートのファイルを削除（metadata.json は触らない）→ 400 doesn't exist → raced", async () => {
    await push(env, base)
    const h0 = env.fake.headOf()!
    env.fake.onBefore('commitActions', () => {
      if (env.fake.headOf() !== h0) return
      const files = Object.fromEntries(
        [...env.fake.files()].map(([p]) => [p, env.fake.fileText(p) ?? ''])
      )
      delete files['.agasteer/notes/Work/todo.md']
      env.fake.seed([files], 'web delete')
    })
    const r = await push(env, { notes: base.notes, leaves: [leaf('11', '1', 'todo', 'mine\n')] })
    expect(r).toMatchObject({
      success: false,
      message: 'github.pushRaced',
      errorCode: 'E-1016',
      httpStatus: 400,
      raced: true,
      parentSha: h0,
    })
    // 何も着地していない（Web の削除が先端のまま。次の取得で比較に回る）
    expect(env.fake.fileText('.agasteer/notes/Work/todo.md')).toBeNull()
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', { httpStatus: 400, reason: 'missing' })
  })

  it('既知の限界: 読み直しから送信までに、Web の編集が同じノートのファイルを書き換え（metadata.json は触らない）→ raced になるが、Web の編集は上書きされる', async () => {
    // metadata.json の last_commit_id は Agasteer 同士の同時 Push にしか効かない。metadata.json に触れない
    // コミットが 1 往復分の窓に入ると、同じパスの update が先端の上に当たり、その編集を置き換える（§1.2・§4.9）。
    // 親が H0 でないので成功扱いにはしない（raced）が、先端はもう自分の内容なので、比較しても取り戻せない
    await push(env, base)
    const h0 = env.fake.headOf()!
    env.fake.onBefore('commitActions', () => {
      if (env.fake.headOf() === h0) {
        env.fake.putFile(
          '.agasteer/notes/Work/todo.md',
          new TextEncoder().encode('web edit\n'),
          'web'
        )
      }
    })
    const r = await push(env, { notes: base.notes, leaves: [leaf('11', '1', 'todo', 'mine\n')] })
    expect(r).toMatchObject({
      success: false,
      message: 'github.pushRaced',
      errorCode: 'E-1016',
      raced: true,
      parentSha: h0,
    })
    const head = env.fake.headOf()!
    const web = env.fake.getCommit(head).parents[0]
    expect(web).not.toBe(h0)
    expect(env.fake.fileText('.agasteer/notes/Work/todo.md', web)).toBe('web edit\n')
    // 今の挙動: Web の編集は先端で自分の内容に置き換わっている
    expect(env.fake.fileText('.agasteer/notes/Work/todo.md')).toBe('mine\n')
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', {
      httpStatus: 201,
      reason: 'parent-moved',
    })
  })
})

// ---------------------------------------------------------------------------
// 4. GitLabWire の Commits API が実測（C4・C10・C20）どおりに振る舞うこと（偽リモートの忠実さ）
// ---------------------------------------------------------------------------

describe('GitLabWire: POST /repository/commits の規則', () => {
  let env: Env
  const P = 'https://gitlab.com/api/v4/projects/group%2Fsub%2Fproject'
  const b64 = (s: string) => Buffer.from(s).toString('base64')
  beforeEach(() => {
    env = makeEnv('gitlab')
    env.fake.seed([{ 'a.md': 'file', 'dir/k.md': 'k' }])
  })
  async function commit(actions: unknown[]) {
    const res = await fetch(`${P}/repository/commits`, {
      method: 'POST',
      headers: { 'PRIVATE-TOKEN': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch: 'main', commit_message: 'm', actions }),
    })
    return { status: res.status, body: await res.json() }
  }
  const create = (file_path: string, content?: string) => ({
    action: 'create',
    file_path,
    encoding: 'base64',
    ...(content === undefined ? {} : { content: b64(content) }),
  })

  it('既にあるパスへの create・無いパスへの update / delete は 400', async () => {
    expect(await commit([create('a.md', 'x')])).toEqual({
      status: 400,
      body: { message: 'A file with this name already exists' },
    })
    expect((await commit([{ action: 'delete', file_path: 'nope.md' }])).status).toBe(400)
    expect(
      (await commit([{ action: 'update', file_path: 'nope.md', encoding: 'base64', content: '' }]))
        .body.message
    ).toBe("A file with this name doesn't exist")
  })

  it('create a.md/x.md → delete a.md は 201 だが黙って落ちる。delete が先なら作られる', async () => {
    const before = env.fake.headOf()
    const r1 = await commit([create('a.md/x.md', 'x'), { action: 'delete', file_path: 'a.md' }])
    expect(r1.status).toBe(201)
    expect(r1.body.parent_ids).toEqual([before])
    expect(Object.keys(fileSet(env.fake)).sort()).toEqual(['dir/k.md'])
    const r2 = await commit([
      create('dir/k.md/y.md', 'y'),
      { action: 'delete', file_path: 'dir/k.md' },
    ])
    expect(r2.status).toBe(201)
    expect(Object.keys(fileSet(env.fake))).toEqual([])
  })

  it('親がファイルのまま残る create は 400（writing tree）', async () => {
    expect((await commit([create('a.md/x.md', 'x')])).status).toBe(400)
  })

  it('今ディレクトリのパスへの create は、下のファイルを黙って消してファイルにする', async () => {
    expect((await commit([create('dir', 'now a file')])).status).toBe(201)
    expect(Object.keys(fileSet(env.fake)).sort()).toEqual(['a.md', 'dir'])
  })

  it('content を省いた create は空ファイル（C20）', async () => {
    await commit([create('.gitkeep')])
    expect(fileSet(env.fake)['.gitkeep']).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
  })

  it('先頭の .. は 400、途中の .. は黙って解決する（C10）', async () => {
    expect((await commit([create('../evil.md', 'x')])).body.message).toBe(
      'Path cannot include directory traversal'
    )
    expect((await commit([create('.agasteer/notes/../note/leaf.md', 'x')])).status).toBe(201)
    expect(fileSet(env.fake)['.agasteer/note/leaf.md']).toBeDefined()
  })

  it('last_commit_id が、そのパスを最後に変えたコミットと違えば 400（C22）', async () => {
    const h0 = env.fake.headOf()!
    const meta = await (
      await fetch(`${P}/repository/files/a.md?ref=${h0}`, {
        headers: { 'PRIVATE-TOKEN': TOKEN },
      })
    ).json()
    expect(meta.last_commit_id).toBe(h0)
    // 他のパスだけを変えたコミットでは、a.md の最終コミットは変わらない
    env.fake.putFile('b.md', new TextEncoder().encode('b'), 'other')
    const upd = (id: string) => ({
      action: 'update',
      file_path: 'a.md',
      encoding: 'base64',
      content: b64('v2'),
      last_commit_id: id,
    })
    expect((await commit([upd(h0)])).status).toBe(201)
    // 今度は a.md を変えたコミットが先端にある
    expect(await commit([upd(h0)])).toEqual({
      status: 400,
      body: { message: 'The file has changed since you started editing it: a.md' },
    })
  })

  it('last_commit_id の照合は、どの action も当てる前に全部行う（照合の拒否が「無い」より先に返る）', async () => {
    const h0 = env.fake.headOf()!
    env.fake.putFile('a.md', new TextEncoder().encode('changed'), 'other')
    expect(
      await commit([
        { action: 'update', file_path: 'nope.md', encoding: 'base64', content: b64('x') },
        {
          action: 'update',
          file_path: 'a.md',
          encoding: 'base64',
          content: b64('v2'),
          last_commit_id: h0,
        },
      ])
    ).toEqual({
      status: 400,
      body: { message: 'The file has changed since you started editing it: a.md' },
    })
  })

  it('先端にそのパスが無ければ last_commit_id で拒否せず、適用の「無い」になる', async () => {
    const h0 = env.fake.headOf()!
    expect(await commit([{ action: 'delete', file_path: 'nope.md', last_commit_id: h0 }])).toEqual({
      status: 400,
      body: { message: "A file with this name doesn't exist" },
    })
  })

  it('空のリポジトリへの最初のコミットはブランチを作る（親なし）', async () => {
    const e = makeEnv('gitlab')
    const res = await fetch(`${P}/repository/commits`, {
      method: 'POST',
      headers: { 'PRIVATE-TOKEN': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch: 'main', commit_message: 'm', actions: [create('.gitkeep')] }),
    })
    expect(res.status).toBe(201)
    expect((await res.json()).parent_ids).toEqual([])
    expect(e.fake.headOf()).not.toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 5. GitLab の Push だけの規則（観点表 T-P1〜P24）
// ---------------------------------------------------------------------------

describe('GitLab の Push だけの規則（観点表 T-P1〜P24）', () => {
  let env: Env
  beforeEach(() => {
    env = makeEnv('gitlab')
  })
  const P = 'https://gitlab.com/api/v4/projects/group%2Fsub%2Fproject'
  const META = '.agasteer/notes/metadata.json'
  const commitsCalls = () => env.calls.filter((c) => c.method === 'POST')
  const commitCount = () => env.fake.opCounts.get('commitActions') ?? 0
  const filesCalls = () => env.calls.filter((c) => c.url.includes('/repository/files/'))
  type Action = { action: string; file_path: string; last_commit_id?: string }
  const actionsOf = (call: { body?: unknown }) => (call.body as { actions: Action[] }).actions
  const lastPostActions = () => actionsOf(commitsCalls()[commitsCalls().length - 1])
  const edited: LocalState = { notes: base.notes, leaves: [leaf('11', '1', 'todo', 'mine\n')] }
  /** 2 回目の getRef（送る直前の読み直し）にだけ `fn` を当てる */
  const onReread = (fn: () => void) => {
    let n = 0
    env.fake.onBefore('getRef', () => {
      if (++n === 2) fn()
    })
  }
  /** 先端の全ファイルを写し、`changes` を当てた内容で 1 コミット積む（他端末の Push） */
  const landOther = (changes: Record<string, string>, message = 'other device') => {
    const files = Object.fromEntries(
      [...env.fake.files()].map(([p]) => [p, env.fake.fileText(p) ?? ''])
    )
    env.fake.seed([{ ...files, ...changes }], message)
  }
  const otherPush = {
    '.agasteer/notes/Work/todo.md': 'from the other device\n',
    [META]: '{"version":1,"notes":{},"leaves":{},"pushCount":9}',
  }
  const manyLeaves: LocalState = {
    notes: [N1],
    leaves: Array.from({ length: 110 }, (_, i) =>
      leaf(String(100 + i), '1', `l${String(i).padStart(3, '0')}`, `body ${i}\n`, i)
    ),
  }

  it('空のリポジトリで送る直前の読み直しが 503 → E-1005 で送らない', async () => {
    onReread(() => env.fake.failNext('getRef', 503))
    const r = await push(env, base)
    expect(r).toMatchObject({
      success: false,
      message: 'github.branchFetchFailed',
      errorCode: 'E-1005',
      httpStatus: 503,
    })
    expect(commitsCalls()).toHaveLength(0)
    expect(env.fake.isEmpty()).toBe(true)
  })

  it('Push の途中でブランチが消えた（読み直しが 404）→ E-1005・httpStatus 404 で、raced にしない', async () => {
    await push(env, base)
    onReread(() => env.fake.failNext('getRef', 404, '404 Branch Not Found'))
    const r = await push(env, edited)
    expect(r).toMatchObject({
      success: false,
      message: 'github.branchFetchFailed',
      errorCode: 'E-1005',
      httpStatus: 404,
    })
    expect(r.raced).toBeUndefined()
    expect(commitCount()).toBe(1)
  })

  it('読み直しの応答が 200 で commit.id が無い → E-1017 で送らない', async () => {
    await push(env, base)
    onReread(() => env.fake.failNext('getRef', 200, 'no commit here'))
    const r = await push(env, edited)
    expect(r).toMatchObject({ success: false, message: 'github.networkError', errorCode: 'E-1017' })
    expect(commitCount()).toBe(1)
  })

  it('読み直しの応答が失われた（dropResponse reject）→ E-1017 で送らない', async () => {
    await push(env, base)
    onReread(() => env.fake.dropResponse('getRef', 'reject'))
    const r = await push(env, edited)
    expect(r).toMatchObject({ success: false, message: 'github.networkError', errorCode: 'E-1017' })
    expect(commitCount()).toBe(1)
  })

  it('README だけの既存リポジトリへの最初の Push: README を残し、ルートの .gitkeep は足さず、metadata.json は last_commit_id なしの create（照合値を読まない）', async () => {
    env.fake.seed([{ 'README.md': '# readme\n' }])
    const r = await push(env, base)
    expect(r.success).toBe(true)
    const files = fileSet(env.fake)
    expect(env.fake.fileText('README.md')).toBe('# readme\n')
    expect(files['.gitkeep']).toBeUndefined()
    expect(files[META]).toBeDefined()
    const meta = lastPostActions().find((a) => a.file_path === META)!
    expect(meta.action).toBe('create')
    expect(meta).not.toHaveProperty('last_commit_id')
    expect(filesCalls()).toHaveLength(0)
  })

  it('照合値の読み取りが 429 → E-1013 で送らない', async () => {
    await push(env, base)
    env.fake.rateLimit('getContents')
    const r = await push(env, edited)
    expect(r).toMatchObject({
      success: false,
      message: 'github.rateLimited',
      errorCode: 'E-1013',
      httpStatus: 429,
    })
    expect(commitCount()).toBe(1)
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', { httpStatus: 429, reason: 'other' })
  })

  it('照合値の読み取りが 404 → E-1014・httpStatus 404 で送らない', async () => {
    await push(env, base)
    env.fake.failNext('getContents', 404, '404 File Not Found')
    const r = await push(env, edited)
    expect(r).toMatchObject({
      success: false,
      message: 'github.commitCreateFailed',
      errorCode: 'E-1014',
      httpStatus: 404,
    })
    expect(commitCount()).toBe(1)
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', { httpStatus: 404, reason: 'other' })
  })

  it('照合値の読み取りの応答が失われた（dropResponse reject）→ E-1017 で送らない', async () => {
    await push(env, base)
    env.fake.dropResponse('getContents', 'reject')
    const r = await push(env, edited)
    expect(r).toMatchObject({ success: false, message: 'github.networkError', errorCode: 'E-1017' })
    expect(commitCount()).toBe(1)
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', { reason: 'other' })
  })

  it('README だけの H0 で、読み直しから送信までに他端末の最初の Push（metadata.json を create）が着地 → 400 already-exists → E-1016。他端末の metadata.json が残る', async () => {
    env.fake.seed([{ 'README.md': '# readme\n' }])
    const h0 = env.fake.headOf()!
    const theirs = '{"version":1,"notes":{},"leaves":{},"pushCount":1}'
    env.fake.onBefore('commitActions', () => {
      if (env.fake.headOf() === h0) landOther({ [META]: theirs })
    })
    const r = await push(env, base)
    expect(r).toMatchObject({
      success: false,
      message: 'github.pushRaced',
      errorCode: 'E-1016',
      httpStatus: 400,
      raced: true,
      parentSha: h0,
    })
    expect(env.fake.fileText(META)).toBe(theirs)
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', {
      httpStatus: 400,
      reason: 'already-exists',
    })
  })

  it('送信が 400「reference does not point to expected object」（真に同時）→ E-1016 raced・httpStatus 400・parentSha は H0', async () => {
    await push(env, base)
    const h0 = env.fake.headOf()!
    env.fake.failNext(
      'commitActions',
      400,
      '9:reference update: reference does not point to expected object.'
    )
    const r = await push(env, edited)
    expect(r).toMatchObject({
      success: false,
      message: 'github.pushRaced',
      errorCode: 'E-1016',
      httpStatus: 400,
      raced: true,
      parentSha: h0,
    })
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', { httpStatus: 400, reason: 'ref-moved' })
  })

  it('送信が 403 insufficient_granular_scope → E-1014・権限不足の固定文言（scopeMissing）・httpStatus 403', async () => {
    await push(env, base)
    env.fake.failNext('commitActions', 403, 'insufficient_granular_scope')
    const r = await push(env, edited)
    expect(r).toMatchObject({
      success: false,
      message: 'settings.gitlab.scopeMissing',
      errorCode: 'E-1014',
      httpStatus: 403,
    })
    expect(r.raced).toBeUndefined()
  })

  it('送信が 401 → E-1014・httpStatus 401', async () => {
    await push(env, base)
    env.fake.failNext('commitActions', 401)
    const r = await push(env, edited)
    expect(r).toMatchObject({
      success: false,
      message: 'github.commitCreateFailed',
      errorCode: 'E-1014',
      httpStatus: 401,
    })
  })

  it('同じノートに「a/b」と「a:b」のリーフ（同じパスが 2 つ）→ 送らずに E-1017・専用の文言（duplicatePath）。診断 duplicate-path、リモートは変わらない', async () => {
    await push(env, base)
    const before = fileSet(env.fake)
    const head = env.fake.headOf()
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const r = await push(env, {
        notes: [N1],
        leaves: [leaf('21', '1', 'a/b', 'one\n'), leaf('22', '1', 'a:b', 'two\n', 1)],
      })
      expect(r).toMatchObject({
        success: false,
        message: 'github.duplicatePath',
        errorCode: 'E-1017',
      })
    } finally {
      errSpy.mockRestore()
      warnSpy.mockRestore()
    }
    expect(commitCount()).toBe(1)
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', { reason: 'duplicate-path' })
    expect(env.fake.headOf()).toBe(head)
    expect(fileSet(env.fake)).toEqual(before)
  })

  it('同じパスが 2 つで送らずに止めたとき console.warn が呼ばれ、console.warn・console.error にノートの本文が入らない', async () => {
    await push(env, base)
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const SECRET_A = 'secret body alpha 7f3a'
    const SECRET_B = 'secret body beta 91c2'
    try {
      await push(env, {
        notes: [N1],
        leaves: [
          leaf('21', '1', 'a/b', `${SECRET_A}\n`),
          leaf('22', '1', 'a:b', `${SECRET_B}\n`, 1),
        ],
      })
      // 専用の文言で返す（#384）ので例外の経路（console.error）は通らない。送る前の検査の warn だけが出る
      expect(warnSpy).toHaveBeenCalled()
      const text = [...errSpy.mock.calls, ...warnSpy.mock.calls]
        .flat()
        .map((a) =>
          a instanceof Error
            ? `${a.message} ${a.stack ?? ''}`
            : typeof a === 'string'
              ? a
              : JSON.stringify(a)
        )
        .join('\n')
      expect(text).not.toContain(SECRET_A)
      expect(text).not.toContain(SECRET_B)
    } finally {
      errSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })

  it('空のリポジトリで、読み直しのあと送信直前に他端末が README.md だけのコミット → 201 でも親が null でないので raced（parentSha なし・httpStatus なし）。README が残る', async () => {
    env.fake.onBefore('commitActions', () => {
      if (env.fake.isEmpty())
        env.fake.putFile('README.md', new TextEncoder().encode('web\n'), 'web')
    })
    const r = await push(env, base)
    expect(r).toMatchObject({
      success: false,
      message: 'github.pushRaced',
      errorCode: 'E-1016',
      raced: true,
    })
    expect(r.parentSha).toBeUndefined()
    expect(r.httpStatus).toBeUndefined()
    expect(env.fake.fileText('README.md')).toBe('web\n')
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', {
      httpStatus: 201,
      reason: 'parent-moved',
    })
  })

  it('201 の応答に parent_ids が無ければ、基準 H0 に対して raced（成功扱いにせず、ref 検証を呼ばない）', async () => {
    await push(env, base)
    const h0 = env.fake.headOf()!
    refVerify.fn.mockClear()
    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await inner(input, init)
      if (init?.method !== 'POST' || res.status !== 201) return res
      const { parent_ids: _drop, ...rest } = await res.json()
      return new Response(JSON.stringify(rest), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    const r = await push(env, edited)
    expect(r).toMatchObject({
      success: false,
      message: 'github.pushRaced',
      errorCode: 'E-1016',
      raced: true,
      parentSha: h0,
    })
    expect(r.commitSha).toBeUndefined()
    expect(refVerify.fn).not.toHaveBeenCalled()
  })

  it('空のリポジトリに中身の無い Push は noChanges（コミット・送信・tree の読み取りなし）。続く中身のある Push はルートの .gitkeep を含む 1 コミット', async () => {
    const r = await push(env, { notes: [], leaves: [] })
    expect(r).toMatchObject({ success: true, message: 'github.noChanges' })
    expect(r.commitSha).toBeUndefined()
    expect(r.parentSha).toBeUndefined()
    expect(commitsCalls()).toHaveLength(0)
    expect(env.fake.history()).toHaveLength(0)
    expect(env.fake.opCounts.get('getTree')).toBeUndefined()

    const r2 = await push(env, base)
    expect(r2.success).toBe(true)
    expect(env.fake.history()).toHaveLength(1)
    expect(fileSet(env.fake)['.gitkeep']).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
  })

  it('H0 の tree が 101 件以上（ページをまたぐ）で 1 リーフだけ変えると、actions はリーフと metadata.json の update 2 件', async () => {
    await push(env, manyLeaves)
    const treeReadsBefore = env.fake.opCounts.get('getTree') ?? 0
    const changed: LocalState = {
      ...manyLeaves,
      leaves: manyLeaves.leaves.map((l, i) => (i === 5 ? { ...l, content: 'changed\n' } : l)),
    }
    const r = await push(env, changed)
    expect(r.success).toBe(true)
    expect((env.fake.opCounts.get('getTree') ?? 0) - treeReadsBefore).toBeGreaterThanOrEqual(2)
    expect(lastPostActions().map((a) => `${a.action} ${a.file_path}`)).toEqual([
      'update .agasteer/notes/Work/l005.md',
      `update ${META}`,
    ])
    expect(env.fake.fileText('.agasteer/notes/Work/l005.md')).toBe('changed\n')
  })

  it('H0 の tree の 2 ページ目が 500 → E-1019（treeFetchFailed）で送らない', async () => {
    await push(env, manyLeaves)
    let n = 0
    env.fake.onBefore('getTree', () => {
      if (++n === 2) env.fake.failNext('getTree', 500)
    })
    const r = await push(env, {
      ...manyLeaves,
      leaves: manyLeaves.leaves.map((l, i) => (i === 0 ? { ...l, content: 'x\n' } : l)),
    })
    expect(r).toMatchObject({
      success: false,
      message: 'github.treeFetchFailed',
      errorCode: 'E-1019',
      httpStatus: 500,
    })
    expect(commitCount()).toBe(1)
  })

  it('照合値を読む直前（＝読み直しの前）に他端末の Push（metadata.json と同じリーフ）が着地 → 読み直しで見つけ、送らずに raced（headMoved）。照合値は H0 で読み、他端末の内容が残る', async () => {
    // 照合値は読み直しの前に取る（読み直しから送信までを 1 往復にする）ので、ここで着地したものは読み直しが見つける
    await push(env, base)
    const h0 = env.fake.headOf()!
    env.fake.onBefore('getContents', () => {
      if (env.fake.headOf() === h0) landOther(otherPush)
    })
    const r = await push(env, edited)
    expect(r).toMatchObject({
      success: false,
      message: 'github.pushRaced',
      errorCode: 'E-1016',
      raced: true,
      parentSha: h0,
    })
    expect(r.httpStatus).toBeUndefined()
    expect(filesCalls().map((c) => c.url)).toEqual([
      `${P}/repository/files/${encodeURIComponent(META)}?ref=${h0}`,
    ])
    expect(commitCount()).toBe(1) // 最初の Push のぶんだけ
    expect(env.fake.fileText('.agasteer/notes/Work/todo.md')).toBe('from the other device\n')
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', { reason: 'head-moved' })
  })

  it('照合値の取得は読み直しの前（読み直しから送信までの間に他の GET を挟まない）', async () => {
    await push(env, base)
    env.calls.length = 0
    expect((await push(env, edited)).success).toBe(true)
    const tail = env.calls.slice(-3).map((c) => `${c.method} ${c.url.replace(P, '').split('?')[0]}`)
    expect(tail).toEqual([
      `GET /repository/files/${encodeURIComponent(META)}`,
      'GET /repository/branches/main',
      'POST /repository/commits',
    ])
  })

  async function racePair(a: LocalState, b: LocalState) {
    await push(env, base)
    const h0 = env.fake.headOf()!
    const history = env.fake.history().length
    const gate = env.fake.hold('commitActions')
    const p1 = push(env, a)
    const p2 = push(env, b)
    await gate.arrived(2)
    gate.releaseNext()
    gate.releaseNext()
    const results = await Promise.all([p1, p2])
    gate.releaseAll()
    return { h0, history, results }
  }

  it('同じ偽リモートに別々の手元から 2 つの Push を同時に → 片方は成功、片方は 400 file-changed で raced（E-1016）。履歴は 1 つだけ増える', async () => {
    const { h0, history, results } = await racePair(edited, {
      notes: base.notes,
      leaves: [base.leaves[0], leaf('12', '2', 'memo', 'other side\n')],
    })
    const ok = results.filter((r) => r.success)
    const lost = results.filter((r) => !r.success)
    expect(ok).toHaveLength(1)
    expect(lost).toHaveLength(1)
    expect(lost[0]).toMatchObject({
      message: 'github.pushRaced',
      errorCode: 'E-1016',
      httpStatus: 400,
      raced: true,
      parentSha: h0,
    })
    expect(env.fake.history()).toHaveLength(history + 1)
    expect(env.fake.getCommit(env.fake.headOf()!).parents).toEqual([h0])
    expect(diag.fn).toHaveBeenCalledWith('commit-failed', {
      httpStatus: 400,
      reason: 'file-changed',
    })
  })

  it('同じ端末で同じ手元の状態を 2 回同時に Push → 後着は 400 になり、兄弟コミットを作らない', async () => {
    const { h0, history, results } = await racePair(edited, edited)
    expect(results.filter((r) => r.success)).toHaveLength(1)
    expect(results.filter((r) => r.raced && r.httpStatus === 400)).toHaveLength(1)
    expect(
      commitsCalls()
        .slice(-2)
        .map((c) => c.status)
    ).toEqual([201, 400])
    expect(env.fake.history()).toHaveLength(history + 1)
    expect(env.fake.getCommit(env.fake.headOf()!).parents).toEqual([h0])
  })

  it('Agasteer の Push → README だけを変える Web のコミット（これが H0）→ もう一度 Push: 成功し、送る last_commit_id は最初の Push のコミット（H0 ではない）', async () => {
    await push(env, base)
    const first = env.fake.headOf()!
    env.fake.putFile('README.md', new TextEncoder().encode('web\n'), 'web')
    const h0 = env.fake.headOf()!
    const r = await push(env, edited)
    expect(r).toMatchObject({ success: true, parentSha: h0 })
    const meta = lastPostActions().find((a) => a.file_path === META)!
    expect(meta.last_commit_id).toBe(first)
    expect(meta.last_commit_id).not.toBe(h0)
  })

  it('既定ブランチが release/notes でも、読み直しの URL は release%2Fnotes、送る branch は release/notes で成功する', async () => {
    vi.unstubAllGlobals()
    const fake = new FakeRemote({ now: () => T0, tokens: [TOKEN], defaultBranch: 'release/notes' })
    const wire = createGitLabWire({ remote: fake, project: 'group/sub/project' })
    vi.stubGlobal('fetch', wire.fetch)
    env = { ...env, fake, calls: wire.calls }
    expect((await push(env, base)).success).toBe(true)
    wire.resetCalls()
    const r = await push(env, edited)
    expect(r.success).toBe(true)
    const branchReads = env.calls.filter((c) => c.url.includes('/repository/branches/'))
    expect(branchReads.length).toBeGreaterThanOrEqual(2)
    for (const c of branchReads) expect(c.url).toBe(`${P}/repository/branches/release%2Fnotes`)
    expect((commitsCalls()[0].body as { branch: string }).branch).toBe('release/notes')
    expect(fake.fileText('.agasteer/notes/Work/todo.md', fake.headOf('release/notes')!)).toBe(
      'mine\n'
    )
  })
})

// ---------------------------------------------------------------------------
// Push の各段階の権限不足（#384・設計書 §4.13）。E コードはその段階のまま、文言だけ scopeMissing
// ---------------------------------------------------------------------------

describe('Push の各段階の権限不足（403 insufficient_granular_scope）', () => {
  let env: Env
  beforeEach(() => {
    env = makeEnv('gitlab')
  })
  const SCOPE = 'insufficient_granular_scope'
  const edited: LocalState = { notes: base.notes, leaves: [leaf('11', '1', 'todo', 'mine\n')] }
  const commitCount = () => env.fake.opCounts.get('commitActions') ?? 0
  /** n 回目の op の呼び出しにだけ `fn` を当てる */
  const onNth = (op: 'getRef' | 'getBlob', nth: number, fn: () => void) => {
    let n = 0
    env.fake.onBefore(op, () => {
      if (++n === nth) fn()
    })
  }

  // 段階・注入・E コード・素の 403 のときの文言
  const cases: {
    name: string
    inject: (body: string) => void
    errorCode: string
    plainMessage: string
  }[] = [
    {
      name: 'プロジェクトの読み（getRepo）',
      inject: (body) => env.fake.failNext('getRepo', 403, body),
      errorCode: 'E-1002',
      plainMessage: 'github.repoFetchFailed',
    },
    {
      name: '最初のブランチの読み（getRef）',
      inject: (body) => env.fake.failNext('getRef', 403, body),
      errorCode: 'E-1005',
      plainMessage: 'github.branchFetchFailed',
    },
    {
      name: 'H0 の tree の読み（getTree）',
      inject: (body) => env.fake.failNext('getTree', 403, body),
      errorCode: 'E-1019',
      plainMessage: 'github.treeFetchFailed',
    },
    {
      name: '送る直前の読み直し（2 回目の getRef）',
      inject: (body) => onNth('getRef', 2, () => env.fake.failNext('getRef', 403, body)),
      errorCode: 'E-1005',
      plainMessage: 'github.branchFetchFailed',
    },
    {
      name: 'metadata.json の blob の読み（getBlob）',
      inject: (body) => onNth('getBlob', 1, () => env.fake.failNext('getBlob', 403, body)),
      errorCode: 'E-1009',
      plainMessage: 'github.metadataFetchFailed',
    },
  ]

  it.each(cases)('$name → $errorCode・scopeMissing・403。送らない', async (c) => {
    await push(env, base)
    c.inject(SCOPE)
    const r = await push(env, edited)
    expect(r).toMatchObject({
      success: false,
      message: 'settings.gitlab.scopeMissing',
      errorCode: c.errorCode,
      httpStatus: 403,
    })
    expect(r.raced).toBeUndefined()
    expect(commitCount()).toBe(1)
  })

  it.each(cases)('$name の素の 403（権限不足の本文なし）は今の文言のまま', async (c) => {
    await push(env, base)
    c.inject('403 Forbidden')
    const r = await push(env, edited)
    expect(r).toMatchObject({
      success: false,
      message: c.plainMessage,
      errorCode: c.errorCode,
      httpStatus: 403,
    })
  })

  it('metadata.json の blob の読みが 429 なら、今までどおり E-1009 の metadataFetchFailed（レート制限の扱いは変えない）', async () => {
    await push(env, base)
    onNth('getBlob', 1, () => env.fake.rateLimit('getBlob'))
    const r = await push(env, edited)
    expect(r).toMatchObject({
      success: false,
      message: 'github.metadataFetchFailed',
      errorCode: 'E-1009',
      httpStatus: 429,
    })
    expect(r.rateLimitInfo).toBeUndefined()
  })
})
