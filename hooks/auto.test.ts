import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import { shouldContinue, taskIdsIn, pickCurrent, startRow, parseCommit, isCommitCmd, commitRow, patchText, guessRow, isDelegateTool, delegateTargets, missingDelegateRow, isReportTurn, mySig } from './auto'
import { litRows } from './register'
import type { Board } from '../types'

const ME = 'aaaa-1111'
test('印から行 id を拾う', async () => {
  expect(taskIdsIn('これを [task:sh1] と [task:sh-2] で。[task:sh1]').join(',')).toBe('sh1,sh-2')
})
test('今の行を決める', async () => {
  const rows = [
    { id: 'a', status: 'todo', worker: ['local_' + ME] },
    { id: 'b', status: 'done', worker: [ME] },
    { id: 'c', status: 'todo' },
  ]
  expect(pickCurrent(rows, ME, [], undefined)).toBe('a')
  expect(pickCurrent(rows, ME, ['c'], undefined)).toBe('c')
  expect(pickCurrent(rows, ME, ['b'], undefined)).toBe('a')
  expect(pickCurrent([...rows, { id: 'd', status: 'todo', worker: [ME] }], ME, [], undefined)).toBe(undefined)
  expect(pickCurrent([...rows, { id: 'd', status: 'doing', worker: [ME] }], ME, [], undefined)).toBe('d')
})
test('始まりで未着手だけ対応中へ', async () => {
  const s = startRow({ id: 'c', status: 'todo', worker: ['x'] }, ME, 'T')
  expect(s.status).toBe('doing')
  expect((s.worker as string[]).join(',')).toBe('x,' + ME)
  expect(startRow({ id: 'c', status: 'check' }, ME, 'T').status).toBe('check')
  expect(startRow({ id: 'c', status: 'hold' }, ME, 'T').status).toBe('hold')
})
test('コミットを拾う', async () => {
  expect(isCommitCmd('cd x && git commit -m "a"')).toBe(true)
  expect(isCommitCmd('git -C foo commit -am a')).toBe(true)
  expect(isCommitCmd('git log')).toBe(false)
  const c = parseCommit('[main 1a2b3c4] [task:sh1] 当たりの直し\n 2 files changed')
  expect(c?.hash).toBe('1a2b3c4')
  expect(commitRow({ id: 'sh1' }, c!, 'T').note).toBe('コミット 1a2b3c4：当たりの直し')
})
test('変える行だけ書く', async () => {
  const text = JSON.stringify({ doneHideMinutes: 5, other: 1, tasks: [{ id: 'a', status: 'todo', extra: 'k' }, { id: 'b', status: 'doing' }] })
  const out = JSON.parse(patchText(text, r => r.id === 'a' ? { ...r, status: 'doing' } : undefined, 'T')!)
  expect(out.other).toBe(1)
  expect(out.tasks[0].extra).toBe('k')
  expect(out.tasks[0].status).toBe('doing')
  expect(out.tasks[1].status).toBe('doing')
  expect(out.updatedAt).toBe('T')
  expect(patchText(text, () => undefined)).toBe(undefined)
})
test('黄色：動いているセッション 1 つにつき 1 行', async () => {
  const now = 10_000_000_000
  const b: Board = { doneHideMinutes: 5, act: { boss: now - 300_000, w1: now - 5_000, w2: now - 5_000 }, bg: { boss: now + 9_000_000 }, cur: { w1: 'b' },
    rowAt: { a: 1, c: 5, d: 3 }, tasks: [
    { id: 'a', title: 'a', status: 'doing', sessions: ['boss'], workers: ['w1'] },
    { id: 'b', title: 'b', status: 'doing', sessions: ['boss'], workers: ['w1', 'w9'] },
    { id: 'c', title: 'c', status: 'doing', sessions: ['boss'], workers: ['w2'] },
    { id: 'd', title: 'd', status: 'doing', sessions: ['boss'], workers: ['w2'] },
    { id: 'e', title: 'e', status: 'doing', sessions: ['boss'] },
  ] }
  expect([...litRows(b, now)].sort().join(',')).toBe('b,c')
})

test('通し：ターンの始まりで対応中、コミットで note', async ($, on) => {
  let file = JSON.stringify({ doneHideMinutes: 5, tasks: [
    { id: 'sh1', title: '係の仕事', status: 'todo', session: 'boss', worker: [] },
    { id: 'other', title: 'ほかの行', status: 'doing', session: 'boss2' },
  ] })
  let ver = 1
  const kv = new Map<string, unknown>()
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: Date.parse('2026-12-13T10:00:00Z') }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('command.register', () => ({ value: { command: 'task-panel-mod' } }))
  on('session.id', () => ({ value: ME }))
  on('store.get', (_, e) => ({ value: kv.get(e.key) }))
  on('store.set', (_, e) => { kv.set(e.key, e.value); return { value: { isSet: true, version: 1 } } })
  on('store.delete', (_, e) => { kv.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...kv.keys()] }))
  on('fs.read', () => ({ value: file }))
  on('fs.stat', () => ({ value: { version: ver, size: file.length } as never }))
  on('fs.write', (_, e) => { file = e.text; ver++; return { value: { isSet: true, version: ver } } })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.status', () => ({ value: undefined }))
  let ctx: readonly string[] = []
  on('prompt.submit', (_, e) => { ctx = e.context ?? []; return { text: e.text } })
  on('tool.call', () => ({ result: { stdout: '[main 1a2b3c4] 直し\n 1 file changed', stderr: '' } }) as never)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'この仕事を [task:sh1] お願い', wait: false } as never)
  let t = JSON.parse(file).tasks
  expect(t[0].status).toBe('doing')
  expect(t[0].worker.join(',')).toBe(ME)
  expect(t[1].status).toBe('doing')
  expect(ctx.join('')).toMatch(/今の行は sh1/)
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "直し"' } as never)
  t = JSON.parse(file).tasks
  expect(t[0].note).toBe('コミット 1a2b3c4：直し')
})

test('止めずに続けさせるかの見分け', async () => {
  expect(shouldContinue('当たり判定を直しました。次に残りの 3 体に取りかかります。')).toBe(true)
  expect(shouldContinue('1 体目まで済み。残りは 2 体です。')).toBe(true)
  expect(shouldContinue('どちらの案にしますか？')).toBe(false)
  expect(shouldContinue('次に進める前に、利用者の答え待ちです。')).toBe(false)
  expect(shouldContinue('全部済みました。以上です。')).toBe(false)
  expect(shouldContinue('直しました。')).toBe(false)
  expect(shouldContinue('')).toBe(false)
})

async function stopper($: Parameters<TestBody>[0], on: Parameters<TestBody>[1]) {
  const file = JSON.stringify({ tasks: [{ id: 'w', title: '係の仕事', status: 'doing', session: 'boss', worker: [ME] }] })
  const kv = new Map<string, unknown>()
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: 1 }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'task-panel-mod' } }))
  on('session.id', () => ({ value: ME }))
  on('store.get', (_, e) => ({ value: kv.get(e.key) }))
  on('store.set', (_, e) => { kv.set(e.key, e.value); return { value: { isSet: true, version: 1 } } })
  on('store.delete', (_, e) => { kv.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...kv.keys()] }))
  on('fs.read', () => ({ value: file }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('classic.Stop', () => ({}))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  return (m: string) => $.classic.Stop({ stop_hook_active: false, last_assistant_message: m, background_tasks: [] } as never)
}
test('通し：設定 keepGoing がオンなら、係が「次に」で止まると続けさせ、上限で止める', { options: { keepGoing: true } }, async ($, on) => {
  const stop = await stopper($, on)
  const blocks: unknown[] = []
  for (let i = 0; i < 4; i++) blocks.push((await stop('1 体目済み。次に 2 体目に取りかかります。')).block)
  expect(typeof blocks[0]).toBe('string')
  expect(typeof blocks[2]).toBe('string')
  expect(blocks[3]).toBe(undefined)
  expect((await stop('どちらにしますか？')).block).toBe(undefined)
})
test('設定 keepGoing は既定でオフ：係が「次に」で止まっても続けさせない', async ($, on) => {
  const stop = await stopper($, on)
  expect((await stop('1 体目済み。次に 2 体目に取りかかります。')).block).toBe(undefined)
})
test('印が無い時は題の言葉で行を当てる', async () => {
  const rows = [
    { id: 'hell', title: '特殊個体ヘルホーン', status: 'check' },
    { id: 'varn', title: '特殊個体ヴァルナッシュ', status: 'doing' },
    { id: 'se', title: '全ボスの技に音', status: 'todo' },
    { id: 'old', title: 'ヘルホーンの絵', status: 'done' },
    { id: 'hold', title: 'ヘルホーンの保留', status: 'hold' },
  ]
  expect(guessRow(rows, 'ヘルホーン f_horn_4 の浮いた炎を消す')).toBe('hell')
  expect(guessRow(rows, 'ゲーム 燃え滾るヴァルナッシュの直し')).toBe('varn')
  expect(guessRow(rows, '全ボスの技に題材の音を付ける')).toBe('se')
  expect(guessRow(rows, '特殊個体の写真')).toBe(undefined)
  expect(guessRow(rows, 'まったく関係のない話')).toBe(undefined)
})

test('書き忘れの点検：係への依頼と報告の番', async () => {
  expect(isDelegateTool('mcp__ccd_session__start_session')).toBe(true)
  expect(isDelegateTool('SendMessage')).toBe(true)
  expect(isDelegateTool('Agent')).toBe(true)
  expect(isDelegateTool('Bash')).toBe(false)
  expect(delegateTargets({ to: 'local_w1', message: 'x' }).join(',')).toBe('w1')
  const now = Date.parse('2026-12-18T10:00:00Z')
  const rows = [
    { id: 'a', session: ME, worker: ['local_w1'], at: '2026-12-18T08:00:00Z' },
    { id: 'b', session: 'other', worker: ['w2'], at: '2026-12-18T09:59:00Z' },
  ]
  expect(missingDelegateRow(rows, ME, ['w1'], now)).toBe(false)
  expect(missingDelegateRow(rows, ME, ['w2'], now)).toBe(true)
  expect(missingDelegateRow([...rows, { id: 'c', session: ME, at: '2026-12-18T09:58:00Z' }], ME, ['w2'], now)).toBe(false)
  expect(missingDelegateRow([], ME, [], now)).toBe(true)
  expect(isReportTurn('<side-sessions-event>係の報告</side-sessions-event>')).toBe(true)
  expect(isReportTurn('_shots\\_kei\\marks.json に新しい印')).toBe(true)
  expect(isReportTurn('ふつうの頼み')).toBe(false)
  expect(mySig(rows, ME)).not.toBe(mySig([{ ...rows[0]!, note: '新' }, rows[1]!], ME))
  expect(mySig(rows, ME)).toBe(mySig([rows[0]!, { ...rows[1]!, note: '他の行' }], ME))
})

test('通し：依頼で行が無いと添え、設定 checkReport がオンなら報告の番で行が変わらないと止める', { options: { checkReport: true } }, async ($, on) => {
  let file = JSON.stringify({ tasks: [{ id: 'x', title: '他', status: 'doing', session: 'other', at: '2026-12-18T09:59:00Z' }] })
  const kv = new Map<string, unknown>()
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: Date.parse('2026-12-18T10:00:00Z') }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'task-panel-mod' } }))
  on('session.id', () => ({ value: ME }))
  on('store.get', (_, e) => ({ value: kv.get(e.key) }))
  on('store.set', (_, e) => { kv.set(e.key, e.value); return { value: { isSet: true, version: 1 } } })
  on('store.delete', (_, e) => { kv.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...kv.keys()] }))
  on('fs.read', () => ({ value: file }))
  on('fs.stat', () => ({ value: { version: 1, size: file.length } as never }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.call', () => ({ result: { ok: true } }) as never)
  on('classic.Stop', () => ({}))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const r1 = await $.tool.call({ tool: 'SendMessage', to: 'local_w1', message: 'お願い' } as never) as { context?: readonly string[] }
  expect((r1.context ?? []).join('')).toMatch(/その作業の行が見当たらない/)
  file = JSON.stringify({ tasks: [{ id: 'y', title: '係', status: 'doing', session: ME, worker: ['local_w1'], at: '2026-12-18T08:00:00Z' }] })
  const r2 = await $.tool.call({ tool: 'SendMessage', to: 'local_w1', message: 'お願い' } as never) as { context?: readonly string[] }
  expect((r2.context ?? []).join('')).toBe('')
  const stop = () => $.classic.Stop({ stop_hook_active: false, last_assistant_message: '伝えました。', background_tasks: [] } as never)
  await $.prompt.submit({ text: '<side-sessions-event>係 w1 の報告</side-sessions-event>', wait: false } as never)
  expect(typeof (await stop()).block).toBe('string')
  expect((await stop()).block).toBe(undefined)
  await $.prompt.submit({ text: '<side-sessions-event>係 w1 の報告</side-sessions-event>', wait: false } as never)
  file = JSON.stringify({ tasks: [{ id: 'y', title: '係', status: 'check', session: ME, worker: ['local_w1'], note: '報告済み・利用者の答え待ち', at: '2026-12-18T10:00:00Z' }] })
  expect((await stop()).block).toBe(undefined)
  await $.prompt.submit({ text: 'ふつうの頼み', wait: false } as never)
  expect((await stop()).block).toBe(undefined)
})

test('設定 checkReport は既定でオフ：報告の番で行が変わらなくても止めない', async ($, on) => {
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('fs.stat', () => ({ value: { version: 1, size: 1 } as never }))
  const stop = await stopper($, on)
  await $.prompt.submit({ text: '<side-sessions-event>係 w1 の報告</side-sessions-event>', wait: false } as never)
  expect((await stop('伝えました。')).block).toBe(undefined)
})
