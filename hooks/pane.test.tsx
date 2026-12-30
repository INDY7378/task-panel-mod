import { expect, test } from 'claude-code/testing'
import { pointerPath, problems, boardText, badgeSvg, headSvg, underColor, meterSvg, meterH } from './register'
import type { Board } from '../types'
import type { SessionContextBreakdown, RenderSurface, CommandRunInput } from 'claude-code'
import type { TestBody } from 'claude-code/testing'
const PANE = { plugin: 'task-panel-mod', component: 'Pane', requestId: 'task-panel-mod',
  props: { title: 'タスク管理', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } } as const
test('パネルが描ける', async ($, on) => {
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: Date.now() }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('command.register', () => ({ value: { command: 'task-panel-mod' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const t = await ui.find({ type: 'Text', text: /タスク/ })
  expect(t).toBeTruthy()
  await ui.unmount()
})

// 3 つのセッションの作業（セッション順で 3 つのまとまりになる）
const TASKS = JSON.stringify({
  doneHideMinutes: 5,
  tasks: [
    { id: 'a1', title: 'ログイン画面の直し', status: 'doing', owner: 'アプリ作り' },
    { id: 'b1', title: '説明を書く', status: 'todo', owner: '文書' },
    { id: 'c1', title: '試験を足す', status: 'hold', owner: '試験' },
  ],
})

// リモートコントロールの先から打った形
const RUN: CommandRunInput = { command: 'task-panel-mod', args: '', origin: { kind: 'bridge' }, presentation: { isFullscreen: false, columns: 80 } }
type Opened = { isPlaced: true } | { isPlaced: false; reason: string }
async function start($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], o: { open?: () => Opened; surfaces?: () => RenderSurface[]; file?: () => string } = {}) {
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: Date.now() }))
  on('ui.open', () => ({ value: o.open ? o.open() : { isPlaced: true } }))
  on('session.surfaces', () => ({ value: o.surfaces ? o.surfaces() : ['desktop'] }))
  on('session.attach', (_, e) => ({ clientId: e.clientId }))
  on('command.register', () => ({ value: { command: 'task-panel-mod' } }))
  on('fs.read', () => ({ value: o.file ? o.file() : TASKS }))
  const kv = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: kv.get(e.key) }))
  on('store.set', (_, e) => { kv.set(e.key, e.value); return { value: { isSet: true, version: 1 } } })
  on('store.keys', () => ({ value: [...kv.keys()] }))
  on('store.delete', (_, e) => { kv.delete(e.key); return { value: undefined } })
  on('session.id', () => ({ value: 'local_test' }))
  on('ui.status', () => ({ value: undefined }))
  // モデルの窓は 100 万、設定の autoCompactWindow で 40 万に狭めた形
  on('session.usage', (_, e) => ({ value: {
    startedAt: 0,
    rateLimits: [],
    context: { tokens: 200_000, window: 1_000_000, percent: 20, ...(e?.breakdown ? { breakdown: { rawMaxTokens: 400_000, autoCompactThreshold: 360_000 } as unknown as SessionContextBreakdown } : {}) },
  } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
}

test('横長の置き場では、一覧を左・使用量を右に置き、一覧を何列かに分ける', async ($, on) => {
  await start($, on)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, bodyColumns: 200, scroll: { offset: 0, bodyRows: 16 } } })
    expect(await ui.find({ key: 'w-usage' })).toBeTruthy()
    expect(await ui.find({ key: 'w-tasks' })).toBeTruthy()
    const order = (await ui.findAll({ type: 'Box' })).map(x => x.key).filter(k => k === 'w-tasks' || k === 'w-usage')
    expect(order).toEqual(['w-tasks', 'w-usage'])
    const groups = await Promise.all(['o:アプリ作り', 'o:文書', 'o:試験'].map(k => ui.find({ key: k })))
    for (const g of groups) {
      expect(g).toBeTruthy()
      // 200 - 使用量 40 - 間 2 = 158 を 3 列に分ける
      expect(g?.props.width).toBe(51)
    }
    expect(await ui.find({ type: 'Text', text: /ログイン画面の直し/ })).toBeTruthy()
    await ui.unmount()
  }
})

test('縦長・幅の狭い置き場では、今までどおり縦に並べる', async ($, on) => {
  await start($, on)
  for (const [cols, rows] of [[60, 40], [120, 60], [90, 10]] as const) {
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: { ...PANE.props, bodyColumns: cols, scroll: { offset: 0, bodyRows: rows } } })
    expect(await ui.find({ key: 'w-usage' })).toBeUndefined()
    const g = await ui.find({ key: 'o:アプリ作り' })
    expect(g).toBeTruthy()
    expect(g?.props.width).toBeUndefined()
    await ui.unmount()
  }
})

test('使用量と件数を表示設定で切り替え、横長で使用量を切ると一覧が全部の幅を使う', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop', props: { ...PANE.props, bodyColumns: 200, scroll: { offset: 0, bodyRows: 16 } } })
  expect(await ui.find({ key: 'pn-doing' })).toBeTruthy()
  await ui.press({ key: 'opt-btn' })
  await ui.press({ key: 'usage-btn' })
  await ui.press({ key: 'count-btn' })
  expect(await ui.find({ key: 'w-usage' })).toBeUndefined()
  expect(await ui.find({ key: 'pn-doing' })).toBeUndefined()
  // 200 を 3 列に分ける（間 2 が 2 つ）
  expect((await ui.find({ key: 'o:アプリ作り' }))?.props.width).toBe(65)
  await ui.press({ key: 'usage-btn' })
  await ui.press({ key: 'count-btn' })
  expect(await ui.find({ key: 'w-usage' })).toBeTruthy()
  expect(await ui.find({ key: 'pn-doing' })).toBeTruthy()
  await ui.unmount()
})

test('コンテキストは自動要約の窓（autoCompactWindow）で割る', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const t = await ui.find({ type: 'Text', text: /200k \/ 400k/ })
  expect(t?.text).toContain('50%')
  expect(await ui.find({ type: 'Text', text: /1000k/ })).toBeUndefined()
  await ui.unmount()
})

test('見張り：確認待ちに残った作業中のメモを見つけ、利用者を待つ普通のメモは見つけない', async () => {
  const hit = (note: string) => problems({ doneHideMinutes: 5, tasks: [{ id: 'a', title: '作業', status: 'check', note }] }, 0).has('a')
  for (const n of ['係が直している', '調べ中', '担当のセッションが実装を続ける', '担当が原因を特定する', 'エージェントが結果を集める', '原因を調査中', '修正中', '一覧を更新中', '作業中', '対応中']) expect([n, hit(n)]).toEqual([n, true])
  for (const n of ['修正済み、利用者の確認待ち', '対策案の承認待ち', 'push 済み・リロード後の確認待ち', '1.0.24 あり・取り込みの指示待ち', '担当のセッションが修正済み・利用者の確認待ち', 'エージェントが調査完了・方針の判断待ち', '対応中の行の色の確認待ち', '作業中断の承認待ち', '画面を見てほしい']) expect([n, hit(n)]).toEqual([n, false])
})

test('見張り：止まった対応中・作業の確認待ち・同じ題を見つける', async () => {
  const now = Date.parse('2026-12-05T09:00:00Z')
  const b: Board = {
    doneHideMinutes: 5,
    act: { aaa: now - 10_000, bbb: now - 3600_000 },
    tasks: [
      { id: 'live', title: '動いている作業', status: 'doing', sessions: ['aaa'] },
      { id: 'idle', title: '止まった作業', status: 'doing', sessions: ['bbb'] },
      { id: 'wk', title: '係に回した作業', status: 'doing', sessions: ['aaa'], workers: ['bbb'] },
      { id: 'chk', title: '確認の作業', status: 'check', note: '係が直している' },
      { id: 'ok', title: '利用者の確認', status: 'check', note: '画面を見てほしい' },
      { id: 'd1', title: 'ボスの絵の直し', status: 'todo' },
      { id: 'd2', title: 'ボスの絵の直し２', status: 'hold' },
      { id: 'fin', title: '止まった作業', status: 'done' },
      { id: 'wait', title: '番待ちの作業', status: 'doing', sessions: ['bbb'], note: 'ブラウザの番待ち' },
      { id: 'n1', title: '今日の分を5200へ', status: 'todo' },
      { id: 'n2', title: '今日の分を5180へ', status: 'todo' },
    ],
  }
  const p = problems(b, now)
  expect(p.has('live')).toBe(false)
  expect(p.get('idle')?.[0]).toMatch(/停止中の「対応中」/)
  expect(p.get('wk')?.[0]).toMatch(/担当のセッションが停止中/)
  expect(p.get('chk')?.[0]).toMatch(/確認待ち/)
  expect(p.has('ok')).toBe(false)
  expect(p.get('d1')?.[0]).toMatch(/1 行にまとめる/)
  expect(p.get('d2')?.[0]).toMatch(/1 行にまとめる/)
  expect(p.has('fin')).toBe(false)
  expect(p.has('wait')).toBe(false)
  expect(p.has('n1')).toBe(false)
  expect(p.has('n2')).toBe(false)
})

test('描ける画面が無いとき、/task-panel-mod は「表示」と言わず、一覧を文字で返し、画面がつながったら開き直す', async ($, on) => {
  let surfaces: RenderSurface[] = []
  const opens: number[] = []
  await start($, on, {
    surfaces: () => surfaces,
    open: () => { opens.push(1); return surfaces.length ? { isPlaced: true } : { isPlaced: false, reason: 'no-surface: no surface is attached' } },
  })
  const r = await $.command.run(RUN)
  expect(r.text).not.toContain('パネルを表示')
  expect(r.text).toContain('表示不可')
  expect(r.text).toContain('no-surface')
  expect(r.text).toContain('対応中 1')
  expect(r.text).toContain('[対応中] ログイン画面の直し')
  expect(r.text).toContain('[保留] 試験を足す')
  expect(r.text).not.toContain('説明を書く')
  expect(r.isTextDisplayOnly).toBe(true)
  // 画面がつながると開き直す
  surfaces = ['mobile']
  const before = opens.length
  await $.session.attach({ surface: 'mobile', clientId: 'mobile:default' })
  expect(opens.length).toBe(before + 1)
  // 描けるときは今までどおり
  const r2 = await $.command.run(RUN)
  expect(r2.text).toBe('タスク管理パネルを表示')
})

test('isPlaced が true でも、画面の一覧が空なら表示不可と返す', async ($, on) => {
  await start($, on, { surfaces: () => [] })
  const r = await $.command.run(RUN)
  expect(r.text).toContain('表示不可（no-surface）')
})

test('文字の一覧は行に上限がある', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ id: `x${i}`, title: `作業${i}`, status: 'doing' as const, note: 'あ'.repeat(60) }))
  const t = boardText(many)
  expect(t.split('\n').length).toBe(1 + 15 + 1)
  expect(t).toContain('ほか 5 件')
  expect(t).toContain('…')
})

test('確認済み：確認待ちを完了へ移し、担当のセッションの次の発言で 1 回だけ伝え、戻せる', async ($, on) => {
  const row = { id: 'k1', title: '画面の確認', status: 'check', pct: 80, note: '修正済み・利用者の確認待ち' }
  let file = JSON.stringify({ tasks: [{ ...row, session: 'local_test' }, { ...row, id: 'k2', title: '別の担当', session: 'other' }, { id: 'd1', title: '作業', status: 'doing', session: 'other' }] })
  let version = 1
  const seenCtx: string[] = []
  on('fs.stat', () => ({ value: { version, size: file.length } as never }))
  on('fs.write', (_, e) => { file = e.text; version++; return { value: { isSet: true, version } } })
  on('prompt.submit', (_, e) => { seenCtx.push((e.context ?? []).join('')); return { text: e.text } })
  await start($, on, { file: () => file })
  const rows = () => Object.fromEntries((JSON.parse(file).tasks as { id: string }[]).map(r => [r.id, r])) as Record<string, Record<string, unknown>>
  const say = async () => { await $.prompt.submit({ text: 'つぎの話', wait: false } as never); return seenCtx[seenCtx.length - 1]! }
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'ok-d1' })).toBeUndefined()
  await ui.press({ key: 'ok-k1' })
  expect(rows().k1).toMatchObject({ status: 'done', pct: 100, confirmed: { by: 'user', pct: 80 } })
  expect(typeof rows().k1!.doneAt).toBe('string')
  expect(rows().k2!.status).toBe('check')
  expect(await say()).toContain('k1「画面の確認」：確認済み')
  expect(await say()).not.toContain('利用者がパネルで変更した行')
  // 伝えた後に戻すと、取り消しを伝える
  await ui.press({ key: 'undo-k1' })
  expect(rows().k1).toMatchObject({ status: 'check', pct: 80 })
  expect(rows().k1!.confirmed).toBeUndefined()
  expect(rows().k1!.doneAt).toBeUndefined()
  expect(await say()).toContain('確認済みの取り消し')
  // 伝える前に戻すと、何も伝えない
  await ui.press({ key: 'ok-k1' })
  await ui.press({ key: 'undo-k1' })
  expect(await say()).not.toContain('利用者がパネルで変更した行')
  // ほかのセッションの行は、このセッションには伝えない
  await ui.press({ key: 'ok-k2' })
  expect(rows().k2!.status).toBe('done')
  expect(await say()).not.toContain('利用者がパネルで変更した行')
  await ui.unmount()
})

test('優先度と進捗率：1 つのバーにまとめ、区切りの線を出さない', async ($, on) => {
  await start($, on, { file: () => JSON.stringify({ tasks: [{ id: 'p1', title: '作業', status: 'doing', pct: 40, priority: 'high', note: 'メモ' }] }) })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'opt-btn' })
  await ui.press({ key: 'under-btn' }) // 題の右に並べる形
  await ui.press({ key: 'usage-btn' }) // 使用量のバーを消し、行のバーだけにする
  const svg = await ui.find({ type: 'Svg' })
  expect(svg?.props.source).toBe(badgeSvg(40, 'high', false))
  expect(svg?.props.width).toBe(48)
  expect(svg?.props.alt).toBe('優先度 高・進捗率 40%')
  expect((await ui.find({ key: 'note-p1' }))?.props.marginLeft).toBe(1)
  expect(await ui.find({ text: /│/ })).toBeUndefined()
  // 片方を切ると、残りの分の幅だけになる
  await ui.press({ key: 'pri-btn' })
  expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(badgeSvg(40, undefined, false))
  await ui.press({ key: 'pri-btn' })
  await ui.press({ key: 'pct-btn' })
  expect((await ui.find({ type: 'Svg' }))?.props.source).toBe(badgeSvg(null, 'high', false))
  expect((await ui.find({ type: 'Svg' }))?.props.width).toBe(16)
  await ui.unmount()
  expect(badgeSvg(40, 'mid', false)).toContain('>40</text>')
  // 進捗率が無い行は枠だけ、0 は塗りなし、100 はバーの右端まで
  expect(badgeSvg(undefined, 'mid', false).match(/<text/g)?.length).toBe(1)
  expect(badgeSvg(0, undefined, false)).not.toContain('width="0.0"')
  expect(badgeSvg(100, 'mid', true)).toContain('<rect x="16" width="32.0"')
})

test('確認済み：バーに重ねた間だけ出し、進捗率を切ったときとモバイルではいつも出す', async ($, on) => {
  await start($, on, { file: () => JSON.stringify({ tasks: [{ id: 'p1', title: '作業', status: 'check', pct: 40 }, { id: 'p2', title: '別の作業', status: 'doing', pct: 10 }] }) })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // 常に出る置き場は無く、重ねる側のボタンだけがある
  expect(await ui.find({ key: 'okb-p1' })).toBeUndefined()
  expect(await ui.find({ key: 'ok-p1' })).toBeTruthy()
  expect(await ui.find({ key: 'ok-p2' })).toBeUndefined()
  const cards = JSON.stringify(await ui.find({ key: 'pct-p1' }))
  expect(cards).toContain('"position":"absolute"')
  expect(cards).toContain('"hover":{"display":"flex"}')
  await ui.press({ key: 'opt-btn' })
  await ui.press({ key: 'pct-btn' })
  expect(await ui.find({ key: 'okb-p1' })).toBeTruthy()
  await ui.press({ key: 'pct-btn' })
  await ui.unmount()
  const m = await $.ui.mount({ ...PANE, surface: 'mobile' })
  expect(await m.find({ key: 'okb-p1' })).toBeTruthy()
  await m.unmount()
})

test('Compact：直接の圧縮が使えないときは /compact を実行し、見出しは使用量とタスクで同じ形', async ($, on) => {
  let direct = 0
  let refuse = false
  const ran: string[] = []
  on('ui.toast', () => ({ value: undefined }))
  on('session.compact', () => { direct++; if (refuse) throw new Error('not here'); return { skip: 'test' } })
  on('command.run', (_, e) => { ran.push(e.command); return { text: '' } })
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const a = (await ui.find({ key: 'h-usage' }))?.props
  const b = (await ui.find({ key: 'h-tasks' }))?.props
  expect([a?.gap, a?.alignItems]).toEqual([b?.gap, b?.alignItems])
  await ui.press({ key: 'compact-btn' })
  expect(direct).toBe(1)
  expect(ran).toEqual([])
  refuse = true
  await ui.press({ key: 'compact-btn' })
  expect(direct).toBe(2)
  expect(ran).toEqual(['compact'])
  await ui.unmount()
})

test('使用量の帯：経過を上・見込みを下に、印と数字で書く', () => {
  const a = meterSvg(28, 31, 90, 320)
  expect(a).toContain('text-anchor="start" fill="#d19a3a">▼経過 31%</text>')
  expect(a).toContain('text-anchor="end" fill="#3fae5a">見込み 90%▲</text>')
  // 100% を超えた見込みは赤で、帯の右端に収める
  const b = meterSvg(80, 40, 200, 320)
  expect(b).toContain('x="320.0" y="36" text-anchor="end" fill="#e06c75">見込み 200%▲')
  // コンテキストは印も字も無い
  expect(meterSvg(50, NaN, null, 320)).not.toContain('<text')
  expect([meterH(31, 90), meterH(3, null), meterH(NaN, null)]).toEqual([40, 26, 12])
})

test('コンテキストの帯に、自動圧縮が始まる位置を出す', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const svg = (await ui.findAll({ type: 'Svg' })).find(x => String(x.props.alt).startsWith('コンテキスト'))
  expect(svg?.props.alt).toBe('コンテキスト 50%・自動圧縮 360k')
  expect(svg?.props.source).toContain('自動圧縮 360k▲')
  expect(svg?.props.height).toBe(26)
  await ui.unmount()
})

test('セッション別：水平線の代わりに、見出しの行を帯にする', async ($, on) => {
  await start($, on, { file: () => JSON.stringify({ tasks: [{ id: 'p1', title: '作業', status: 'doing', owner: '甲' }, { id: 'p2', title: '別の作業', status: 'doing', owner: '乙' }] }) })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  if (!(await ui.find({ key: 'fold-甲' }))) {
    await ui.press({ key: 'opt-btn' })
    await ui.press({ key: 'ses-btn' })
  }
  expect(await ui.find({ key: 'fold-甲' })).toBeTruthy()
  expect(await ui.find({ key: 'fold-乙' })).toBeTruthy()
  expect(await ui.find({ text: /─/ })).toBeUndefined()
  expect((await ui.find({ key: 'sbar-乙' }))?.props.backgroundColor).toBe('promptBorder')
  await ui.unmount()
})

test('入力欄の上：状態の区切りは線でなく、見出しの色', async ($, on) => {
  await start($, on)
  const p = await $.ui.mount({ ...PANE, surface: 'desktop' })
  if (!(await p.find({ key: 'band-btn' }))) await p.press({ key: 'opt-btn' })
  const mountBand = () => $.ui.mount({ plugin: 'task-panel-mod', component: 'AbovePrompt', props: { hasSurvey: false }, surface: 'desktop' } as unknown as Parameters<typeof $.ui.mount>[0])
  let ui = await mountBand()
  if (!(await ui.find({ key: 'band-toggle' }))) {
    await ui.unmount()
    await p.press({ key: 'band-btn' })
    ui = await mountBand()
  }
  await ui.press({ key: 'band-toggle' })
  expect((await ui.find({ key: 'gh-doing' }))?.props.backgroundColor).toBe('#e5c07b')
  expect((await ui.find({ key: 'gh-hold' }))?.props.backgroundColor).toBe('#e06c75')
  expect(await ui.find({ text: /─/ })).toBeUndefined()
  await ui.unmount()
  await p.unmount()
})

test('下線バー：優先度は行の頭、進捗率は題の下。切ると題の右のバーに戻る', async ($, on) => {
  await start($, on, { file: () => JSON.stringify({ tasks: [{ id: 'p1', title: '作業', status: 'check', pct: 40, priority: 'high', note: 'メモ' }] }) })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const head = JSON.stringify(await ui.find({ key: 'head-p1' }))
  expect(head).toContain('優先度 高')
  expect(head).toContain('"alignSelf":"flex-end"') // 下端をバーとそろえる
  expect(head).not.toContain('進捗率')
  const col = JSON.stringify(await ui.find({ key: 'pct-p1' }))
  expect((await ui.find({ key: 'under-p1' }))?.props.width).toBe('100%')
  expect(JSON.stringify(await ui.find({ key: 'under-p1' }))).toContain('"40%"')
  expect(col).toContain('q-p1')
  expect(JSON.stringify(await ui.find({ key: 'num-p1' }))).toContain('"40"')
  expect(col).toContain('ok-p1')
  await ui.press({ key: 'opt-btn' })
  await ui.press({ key: 'under-btn' })
  expect(await ui.find({ key: 'head-p1' })).toBeUndefined()
  expect(JSON.stringify(await ui.find({ key: 'pct-p1' }))).toContain('優先度 高・進捗率 40%')
  await ui.unmount()
  expect(headSvg('check', undefined, false)).not.toContain('<text')
  expect(underColor(50, true)).toMatch(/^#[0-9a-f]{6}$/)
  expect(underColor(50, true)).not.toBe(underColor(50, false))
})

test('ツールチップ：欄に収まらないメモと題だけに付く', async ($, on) => {
  const long = '長いメモ'.repeat(20)
  await start($, on, { file: () => JSON.stringify({ tasks: [{ id: 'p1', title: '作業', status: 'doing', pct: 40, note: long }, { id: 'p2', title: '別の作業', status: 'doing', pct: 10, note: '短い' }] }) })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const a = JSON.stringify(await ui.find({ key: 'note-p1' }))
  expect(a).toContain('"position":"absolute"')
  expect(await ui.findAll({ type: 'Text', text: long })).toHaveLength(2) // 行の字とツールチップ
  expect(a).toContain('"hover":{"display":"flex"}')
  expect(a).toContain('"top":1.05')
  expect(a).toContain('"left":-1')
  // 下の行ほど先に書く（ツールチップが下の行の手前に描かれる）
  const keys = (await ui.findAll({ type: 'Button' })).map(x => String(x.key ?? x.props.key)).filter(k => k.startsWith('q-'))
  expect(keys).toEqual(['q-p2', 'q-p1'])
  expect(JSON.stringify(await ui.find({ key: 'note-p2' }))).not.toContain('"position":"absolute"')
  expect(JSON.stringify(await ui.find({ key: 'pct-p1' }))).not.toContain('"position":"absolute"')
  await ui.unmount()
})

test('表示設定：デスクトップは重ねて出すメニュー、モバイルは押して並べる', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const box = JSON.stringify(await ui.find({ key: 'opt-box' }))
  expect(box).toContain('"position":"absolute"')
  expect(box).toContain('■ メモ')
  await ui.press({ key: 'note-btn' })
  expect(JSON.stringify(await ui.find({ key: 'opt-box' }))).toContain('□ メモ')
  await ui.unmount()
  const m = await $.ui.mount({ ...PANE, surface: 'mobile' })
  expect(await m.find({ key: 'opt-box' })).toBeUndefined()
  expect(await m.find({ key: 'note-btn' })).toBeUndefined()
  await m.press({ key: 'opt-btn' })
  expect(await m.find({ key: 'note-btn' })).toBeTruthy()
  await m.unmount()
})

// tasks-path.txt のあるフォルダ。読めるファイルを files に並べる
async function startFiles($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], files: Record<string, string>) {
  const norm = (x: string) => x.replace(/\\/g, '/')
  const hit = (path: string) => Object.keys(files).find(k => norm(path) === k || (k.startsWith('.claude/') && norm(path).endsWith('/' + k) && !norm(path).includes('shared')))
  on('fs.exists', (_, e) => ({ value: hit(e.path) !== undefined }))
  const reads: string[] = []
  const kv = new Map<string, unknown>()
  on('fs.read', (_, e) => { reads.push(norm(e.path)); const k = hit(e.path); if (k === undefined) throw new Error('ENOENT'); return { value: files[k]! } })
  on('store.get', (_, e) => ({ value: kv.get(e.key) }))
  on('store.set', (_, e) => { kv.set(e.key, e.value); return { value: { isSet: true, version: 1 } } })
  on('store.keys', () => ({ value: [...kv.keys()] }))
  on('store.delete', (_, e) => { kv.delete(e.key); return { value: undefined } })
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: Date.now() }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('command.register', () => ({ value: { command: 'task-panel-mod' } }))
  on('session.id', () => ({ value: 'local_test' }))
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [], context: { tokens: 0, window: 1_000_000, percent: 0 } } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const notes: string[] = []
  on('prompt.submit', (_, e) => { notes.push((e.context ?? []).join('\n')); return { text: e.text } })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'こんにちは' } as Parameters<typeof $.prompt.submit>[0])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  return { reads, note: notes.join('\n'), kv, ui }
}
const ONE = (title: string) => JSON.stringify({ tasks: [{ id: 'z1', title, status: 'doing' }] })

test('読み先：tasks-path.txt があれば、指した先を読み、添え書きにもそのパスを出す', async ($, on) => {
  const o = await startFiles($, on, { '.claude/tasks-path.txt': 'C:/shared/tasks.json\r\nメモ', 'C:/shared/tasks.json': ONE('共有の作業'), '.claude/tasks.json': ONE('手元の作業') })
  expect(await o.ui.find({ text: /共有の作業/ })).toBeTruthy()
  expect(await o.ui.find({ text: /手元の作業/ })).toBeUndefined()
  expect(o.note).toContain('C:/shared/tasks.json')
  await o.ui.unmount()
})

test('読み先：tasks-path.txt が無ければ、作業フォルダの一覧を読む', async ($, on) => {
  const o = await startFiles($, on, { '.claude/tasks.json': ONE('手元の作業') })
  expect(await o.ui.find({ text: /手元の作業/ })).toBeTruthy()
  expect(o.note).toContain('（.claude/tasks.json。')
  await o.ui.unmount()
})

test('読み先：指した先が無ければ、パスをエラーに出し、最初の洗い出しを始めない', async ($, on) => {
  const o = await startFiles($, on, { '.claude/tasks-path.txt': 'C:/shared/none.json', '.claude/tasks.json': ONE('手元の作業') })
  expect(await o.ui.find({ text: /読み込み不可：C:\/shared\/none\.json/ })).toBeTruthy()
  expect(await o.ui.find({ text: /手元の作業/ })).toBeUndefined()
  expect(o.note).toContain('C:/shared/none.json')
  expect(o.note).not.toContain('最初の準備')
  expect(o.kv.has('initClaim')).toBe(false)
  await o.ui.unmount()
})

test('読み先：tasks-path.txt は .json のフルパスだけを受け付ける', () => {
  expect(pointerPath('\uFEFFC:\\a b\\tasks.json\n')).toBe('C:\\a b\\tasks.json')
  expect(pointerPath('/home/a/tasks.json')).toBe('/home/a/tasks.json')
  expect(pointerPath('\n')).toBe('')
  for (const bad of ['\\\\host\\s\\tasks.json', '//host/s/tasks.json', '../tasks.json', 'C:/a/settings.txt']) expect(pointerPath(bad)).toBeUndefined()
})

test('一覧の形：行の配列だけのファイルも読み、添え書きにファイル全体の形を書く', async ($, on) => {
  const o = await startFiles($, on, { '.claude/tasks.json': '[null,{"id":"z1","title":"配列の作業","status":"doing"}]' })
  expect(await o.ui.find({ text: /配列の作業/ })).toBeTruthy()
  expect(o.note).toContain('{"doneHideMinutes":5,"tasks":[')
  await o.ui.unmount()
})

test('一覧の形：行の配列が無ければ、空の一覧にせずエラーを出す', async ($, on) => {
  const o = await startFiles($, on, { '.claude/tasks.json': '{"items":[]}' })
  expect(await o.ui.find({ text: /一覧のファイルの形が不正/ })).toBeTruthy()
  await o.ui.unmount()
})
