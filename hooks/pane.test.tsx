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
