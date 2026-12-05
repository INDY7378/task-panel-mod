import { expect, test } from 'claude-code/testing'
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

import { problems } from './register'
import type { Board } from '../types'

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
  expect(p.get('idle')?.[0]).toMatch(/止まっている対応中/)
  expect(p.get('wk')?.[0]).toMatch(/係は止まっている/)
  expect(p.get('chk')?.[0]).toMatch(/確認待ち/)
  expect(p.has('ok')).toBe(false)
  expect(p.get('d1')?.[0]).toMatch(/1 行にまとめる/)
  expect(p.get('d2')?.[0]).toMatch(/1 行にまとめる/)
  expect(p.has('fin')).toBe(false)
  expect(p.has('wait')).toBe(false)
  expect(p.has('n1')).toBe(false)
  expect(p.has('n2')).toBe(false)
})
