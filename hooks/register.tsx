import { atom, read, update } from 'claude-code'
import type { Register, EngineInterface } from 'claude-code'

import type { Board, Task, TaskStatus, Usage, Priority } from '../types'
import { taskIdsIn, pickCurrent, startRow, parseCommit, isCommitCmd, commitRow, patchText, workersOf, shouldContinue, guessRow, isDelegateTool, delegateTargets, missingDelegateRow, isReportTurn, mySig, rowId, confirmRow, unconfirmRow } from './auto'
import type { Row } from './auto'

// 作業の一覧（Claude が書きかえる JSON）。場所は設定（userConfig の file）で変えられる。
// 設定が空なら、開いているフォルダの .claude/tasks-path.txt の 1 行目が指すファイル、それも無ければ .claude/tasks.json を読む
const DEFAULT_FILE = '.claude/tasks.json'
const POINTER = '.claude/tasks-path.txt'
let FILE = DEFAULT_FILE
/** 設定 file で決まっているか（決まっていれば tasks-path.txt は見ない） */
let FILE_FIXED = false
/** tasks-path.txt で決まっているか */
let FILE_POINTED = false
let POINTER_BAD = false
/**
 * tasks-path.txt の 1 行目を読む。空なら ''、使えない指定なら undefined。
 * clone したリポジトリに入っていることもあるので、.json のフルパスだけを受け付け、ネットワークの場所（\\ や //）は断る
 */
export function pointerPath(text: string): string | undefined {
  const line = (text.replace(/^\uFEFF/, '').split(/\r?\n/)[0] ?? '').trim()
  if (line === '') return ''
  const isFull = /^[A-Za-z]:[\\/]/.test(line) || /^\/(?!\/)/.test(line)
  return isFull && line.length <= 400 && /\.json$/i.test(line) && !/[\u0000-\u001f<>|"*?]/.test(line) ? line : undefined
}
/** 読み先を決める。tasks-path.txt を一時的に読めないときは、今の読み先のままにする（別の一覧に書かないため） */
async function resolveFile($: EngineInterface): Promise<void> {
  if (FILE_FIXED) return
  try {
    const at = (await $.fs.exists(POINTER)) ? pointerPath(String(await $.fs.read(POINTER))) : ''
    POINTER_BAD = at === undefined
    FILE_POINTED = !!at
    FILE = at || DEFAULT_FILE
  } catch {}
}
const PANE = 'task-panel-mod'
const TITLE = 'タスク管理'
const EMPTY: Board = { doneHideMinutes: 5, tasks: [] }

const board = atom({ plugin: 'task-panel-mod', key: 'board' } as const, EMPTY, { shape: 'board-1' })
const open = atom({ plugin: 'task-panel-mod', key: 'open' } as const, true, { shape: 'open-2' })
const seen = atom({ plugin: 'task-panel-mod', key: 'seen' } as const, [] as string[], { shape: 'seen-1' })
const mine = atom({ plugin: 'task-panel-mod', key: 'mine' } as const, false, { shape: 'mine-1' })
let MY_ID = ''
// 一覧のファイルがまだ無く、最初の洗い出しも済んでいないとき true（最初に入れた人だけ）
let NEEDS_INIT = false
const showOpts = atom({ plugin: 'task-panel-mod', key: 'showOpts' } as const, false, { shape: 'opts-1' })
const bySession = atom({ plugin: 'task-panel-mod', key: 'bySession' } as const, true, { shape: 'bys-1' })
const folded = atom({ plugin: 'task-panel-mod', key: 'folded' } as const, [] as string[], { shape: 'fold-1' })
const autoHide = atom({ plugin: 'task-panel-mod', key: 'autoHide' } as const, false, { shape: 'hide-1' })
const showPri = atom({ plugin: 'task-panel-mod', key: 'showPri' } as const, true, { shape: 'pri-1' })
const showPct = atom({ plugin: 'task-panel-mod', key: 'showPct' } as const, true, { shape: 'pct-1' })
const showCount = atom({ plugin: 'task-panel-mod', key: 'showCount' } as const, true, { shape: 'count-1' })
/** 行の形：入りは、優先度を行の頭・進捗率を題の下線にする。切りは、題の右に優先度と進捗率のバーを並べる */
const underBar = atom({ plugin: 'task-panel-mod', key: 'underBar' } as const, true, { shape: 'under-1' })
const showUsage = atom({ plugin: 'task-panel-mod', key: 'showUsage' } as const, true, { shape: 'usage-show-1' })
const band = atom({ plugin: 'task-panel-mod', key: 'band' } as const, false, { shape: 'band-1' })
const bandPick = atom({ plugin: 'task-panel-mod', key: 'bandPick' } as const, '' as TaskStatus | '', { shape: 'pick-1' })

// 色：対応中＝黄・未着手＝白・保留＝赤・完了＝グレー
const COLOR: Record<TaskStatus, string> = { doing: '#e5c07b', check: '#c678dd', todo: '#f2f2f2', hold: '#e06c75', done: '#8a8a8a' }
const LABEL: Record<TaskStatus, string> = { doing: '対応中', check: '確認待ち', todo: '未着手', hold: '保留', done: '完了' }
const ORDER: Record<TaskStatus, number> = { doing: 0, check: 1, hold: 2, todo: 3, done: 4 }

const bandOpen = atom({ plugin: 'task-panel-mod', key: 'bandOpen' } as const, false, { shape: 'bopen-1' })
const usage = atom({ plugin: 'task-panel-mod', key: 'usage' } as const, { limits: [], ctx: 0, ctxTokens: 0, ctxWindow: 0 } as Usage, { shape: 'usage-1' })

// 使用量：Claude 本体の数字を自分で読む（使用量のペースの mod には触らない）
const WIN: Record<string, { name: string; span: number }> = {
  five_hour: { name: '5時間', span: 5 * 3600_000 },
  seven_day: { name: '週間', span: 7 * 86400_000 },
}
function left(ms: number): string {
  if (ms <= 0) return 'まもなく'
  const h = Math.floor(ms / 3600_000), d = Math.floor(h / 24)
  return d > 0 ? `${d}日${h % 24}時間` : `${h}時間${Math.floor((ms % 3600_000) / 60_000)}分`
}
async function measure($: EngineInterface): Promise<void> {
  try {
    const u = await $.session.usage()
    await update($, usage, () => ({
      limits: u.rateLimits.map(r => ({ kind: r.kind, pct: r.percentUsed, resetsAt: r.resetsAt })),
      ctx: u.context.percent ?? 0,
      ctxTokens: u.context.tokens ?? 0,
      ctxWindow: u.context.window,
    }))
  } catch {}
  await measureLimit($)
}
// コンテキストの上限：自動の要約の窓（設定の autoCompactWindow・環境変数 CLAUDE_CODE_AUTO_COMPACT_WINDOW など）。
// /context と同じ数字を、手元の見積もり（summary：API を使わない）から読む。読めなければモデルの窓のまま
async function measureLimit($: EngineInterface): Promise<void> {
  try {
    const b = (await $.session.usage({ breakdown: 'summary' })).context.breakdown
    const lim = b?.rawMaxTokens ?? 0
    // 自動圧縮が始まるトークン数（自動圧縮がオフなら無い）
    const auto = b?.autoCompactThreshold
    if (lim > 0) await update($, usage, v => ({ ...v, ctxLimit: lim, ctxAuto: auto !== undefined && auto > 0 ? auto : undefined }))
  } catch {}
}

/**
 * 会話の圧縮（/compact と同じ。手順は usage-pace と同じ）。デスクトップアプリのセッションでは
 * $.session.compact が使えないため、/compact のコマンドを実行する（応答中なら、応答の後に始まる）
 */
let compacting = false
async function compactNow($: EngineInterface): Promise<void> {
  if (compacting) return
  compacting = true
  $.ui.toast('Compact 開始')
  try {
    const r = await $.session.compact()
    $.ui.toast(r.skip !== undefined ? `Compact 中止：${r.skip}` : 'Compact 完了')
    await measure($)
    compacting = false
    return
  } catch {}
  // 圧縮は mod の処理の制限時間（10 秒）より長くかかるので、終わりを待たずに戻る
  void $.command.run({ command: 'compact' })
    .catch(() => $.prompt.submit({ text: '/compact', asUser: true }))
    .catch(() => { $.ui.toast('Compact 実行不可') })
    .finally(() => { compacting = false })
}

// 優先度：高＝赤・中＝白・低＝青（ふだんは中）
const PRI_COLOR: Record<Priority, string> = { high: '#e06c75', mid: '#f2f2f2', low: '#4a90d9' }
const PRI_LABEL: Record<Priority, string> = { high: '高', mid: '中', low: '低' }
const PRI_ORDER: Record<Priority, number> = { high: 0, mid: 1, low: 2 }

const isStatus = (v: unknown): v is TaskStatus => v === 'doing' || v === 'check' || v === 'todo' || v === 'hold' || v === 'done'

function parse(text: string): Board {
  const json = JSON.parse(text) as unknown
  // 正しい形は {"tasks":[…]}。行の配列だけで書かれたファイルも同じように読む
  const raw = (Array.isArray(json) ? { tasks: json } : json && typeof json === 'object' ? json : {}) as Record<string, unknown>
  // 行の配列が無ければ、空の一覧に見せずに形の間違いを知らせる
  if (!Array.isArray(raw.tasks)) return { ...EMPTY, error: `一覧のファイルの形が不正：{"tasks":[…]} の形で指定（${FILE}）` }
  const min = Number(raw.doneHideMinutes)
  const tasks: Task[] = []
  for (const t of raw.tasks) {
    if (!t || typeof t !== 'object') continue
    const o = t as Record<string, unknown>
    if (typeof o.title !== 'string' || !isStatus(o.status)) continue
    tasks.push({
      id: typeof o.id === 'string' ? o.id : o.title,
      title: o.title,
      status: o.status,
      note: typeof o.note === 'string' ? o.note : undefined,
      priority: o.priority === 'high' || o.priority === 'low' ? o.priority : 'mid',
      active: o.active === true && o.status === 'doing',
      pct: Number.isFinite(Number(o.pct)) && o.pct !== undefined && o.pct !== null ? Math.max(0, Math.min(100, Math.round(Number(o.pct)))) : o.status === 'done' ? 100 : 0,
      doneAt: typeof o.doneAt === 'string' ? o.doneAt : undefined,
      open: typeof o.open === 'string' && /^local_[\w-]+$/.test(o.open) ? o.open : undefined,
      owner: typeof o.owner === 'string' && o.owner.trim() !== '' ? o.owner.trim() : undefined,
      sessions: typeof o.session === 'string' ? [o.session] : Array.isArray(o.session) ? o.session.filter((x): x is string => typeof x === 'string') : undefined,
      workers: typeof o.worker === 'string' ? [o.worker] : Array.isArray(o.worker) ? o.worker.filter((x): x is string => typeof x === 'string') : undefined,
      at: typeof o.at === 'string' ? o.at : undefined,
      confirmed: o.status === 'done' && !!o.confirmed && typeof o.confirmed === 'object',
    })
  }
  // 同じ id の作業が何度書かれていても 1 行だけ出す（あとに書かれた物を使う）
  const byId = new Map<string, Task>()
  for (const t of tasks) byId.set(t.id, t)
  tasks.splice(0, tasks.length, ...byId.values())
  return {
    doneHideMinutes: Number.isFinite(min) && min >= 0 ? min : 5,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined,
    tasks,
  }
}

/** 完了から doneHideMinutes 分たった物は出さない（doneAt が無い完了も出さない） */
// 上のボタンが入っているときの字の色（目にやさしい水色）
const ON_COLOR = '#7cc4f0'

const NL = String.fromCharCode(10)

// 入れる所の前に字があり、行の頭でなければ、先に改行を入れる（続けて押しても 1 行ずつ並ぶ）
async function lead($: EngineInterface): Promise<string> {
  try {
    const { text, cursor } = await $.prompt.read()
    const before = text.slice(0, cursor ?? text.length)
    return before !== '' && !before.endsWith(NL) ? NL : ''
  } catch { return '' }
}

// いつもの頼み：このセッションでの作業を、一覧のファイルに書いて管理する
function keepText(): string {
  return [
    '# タスク管理（task-panel-mod）',
    `利用者は作業の一覧（${FILE}。相対の場所なら作業フォルダから）をパネルで見ている。このセッションで利用者に依頼された作業は、1 回で終わる確認や調査（例：PR を見て）も含めて、必ずこの一覧に書いて管理する（あいさつや雑談だけは書かない）。1 回で終わった作業は、done と doneAt を付けた 1 行でよい。`,
    '- ファイル全体の形は {"doneHideMinutes":5,"tasks":[行, …]}。行の配列だけのファイルにしない。ファイルが無ければ、この形で作る。',
    `- 作業を始める前に、まず行を追加する（1 回で終わる作業も、先に doing で書く。終わってから書くのは不可）。id は短く重複しない値、status は doing、owner はこのセッションの名前、session は "${MY_ID}"、pct・title・note も書く。`,
    '- 黄色（実行中）の表示はパネルが自動で決める。active は書かなくてよい。',
    '- priority は、利用者が「急ぎ」「最優先」と言えば high、「あとでいい」と言えば low、それ以外は必ず mid（自分の判断で high・low にしない）。',
    '- 進んだとき・止まったとき：pct と note を更新する。利用者の確認・回答を待つなら check、意図して止めるなら hold。終わったら done にし、doneAt に現在の時刻（ISO）を書く。',
    '- 書くときは毎回ファイルを読み直し、自分の行だけを変更する（ほかのセッションの行は削除・変更しない）。',
    `- ほかのセッションから依頼された作業は、依頼した側が行を書くので、自分では行を追加しない。ただし、その作業の行の worker（配列）に "${MY_ID}" が無ければ、それだけを追加する（ほかは変更しない）。`,
    '- 書式：title は 15 文字以内、note は「何が済んで、次に何を待つか」を 30 文字程度で書く。',
  ].join(NL)
}

function firstRunText(): string {
  return [
    '# タスク管理の最初の準備（task-panel-mod の mod をインストールした直後の、1 回だけの依頼）',
    `タスク管理のパネルが読む一覧のファイル（${FILE}。相対の場所なら作業フォルダから）が、まだ無い。`,
    '次の返事では、利用者の話に答えたうえで、次のことを行う。',
    '1. このフォルダの現在の作業を洗い出す：git の状態・最近のコミット・TODO や FIXME・README や計画のメモ・この会話の内容から、途中の作業と予定の作業を抽出する。',
    '2. 一覧のファイルを作る。形：{"doneHideMinutes":5,"tasks":[{"id","title","status","priority","pct","note"}]}。status は doing（対応中）・check（利用者の確認待ち）・hold（意図して保留）・todo（未着手）・done（完了。doneAt に ISO の時刻）。priority は high・mid・low（通常は mid）。pct は 0〜100。owner には、この作業を担当するセッションの名前（アプリの左の一覧に出る名前。分からなければ利用者に聞く）を書く。title は 15 文字以内、note は「何が済んで、次に何を待つか」を 30 文字程度で書く。',
    '3. 抽出した作業を短く示し、不足や間違いがないか利用者に確認する。',
    '4. これから作業の状態が変わるたびに一覧を更新する規定を、CLAUDE.md に追加してよいか利用者に確認する（許可があれば追加する）。',
    '一覧のファイルを作成すると、この依頼は自動で表示されなくなる。',
  ].join(NL)
}

// ボタンの入り切りは $.store に残し、次に開くセッションもその設定で始める（初めの値は最初の 1 回だけ）
type PrefKey = 'showPri' | 'showPct' | 'note' | 'band' | 'mine' | 'bySession' | 'autoHide' | 'showOpts' | 'showCount' | 'showUsage' | 'underBar'
const PREF_KEYS: PrefKey[] = ['showPri', 'showPct', 'note', 'band', 'mine', 'bySession', 'autoHide', 'showOpts', 'showCount', 'showUsage', 'underBar']

// 検査が読めるよう、atom ごとに書き分ける（f が undefined なら今の値を返すだけ）
async function setPref($: EngineInterface, k: PrefKey, f?: (x: boolean) => boolean): Promise<boolean> {
  const g = f ?? ((x: boolean) => x)
  switch (k) {
    case 'showPri': return update($, showPri, g)
    case 'showPct': return update($, showPct, g)
    case 'note': return update($, open, g)
    case 'band': return update($, band, g)
    case 'mine': return update($, mine, g)
    case 'bySession': return update($, bySession, g)
    case 'autoHide': return update($, autoHide, g)
    case 'showOpts': return update($, showOpts, g)
    case 'showCount': return update($, showCount, g)
    case 'underBar': return update($, underBar, g)
    case 'showUsage': return update($, showUsage, g)
  }
}

async function togglePref($: EngineInterface, k: PrefKey): Promise<void> {
  const v = await setPref($, k, x => !x)
  try {
    const cur = (await $.store.get('prefs')) as Record<string, boolean> | undefined
    await $.store.set('prefs', { ...(cur && typeof cur === 'object' ? cur : {}), [k]: v })
  } catch {}
  if (k === 'autoHide' || k === 'mine') await load($)
}

async function loadPrefs($: EngineInterface): Promise<void> {
  try {
    const cur = (await $.store.get('prefs')) as Record<string, unknown> | undefined
    if (!cur || typeof cur !== 'object') return
    for (const k of PREF_KEYS) {
      const v = cur[k]
      if (typeof v === 'boolean') await setPref($, k, () => v)
    }
  } catch {}
}

async function toggleFold($: EngineInterface, o: string): Promise<void> {
  await update($, folded, v => v.includes(o) ? v.filter(x => x !== o) : [...v, o])
}

async function toggleHide($: EngineInterface): Promise<void> {
  // 自動非表示で消えた完了は既読とみなす：切る前に、もう消えている完了へ見た印を付ける（切っても出てこない）
  if (await read($, autoHide)) {
    const b = await read($, board)
    const now = await $.clock.now()
    const limit = b.doneHideMinutes * 60_000
    const gone = b.tasks.filter(t => t.status === 'done' && !(t.doneAt && now - Date.parse(t.doneAt) < limit))
    if (gone.length > 0) await markSeen($, gone)
  }
  const hv = await update($, autoHide, v => !v)
  try {
    const cur = (await $.store.get('prefs')) as Record<string, boolean> | undefined
    await $.store.set('prefs', { ...(cur && typeof cur === 'object' ? cur : {}), autoHide: hv })
  } catch {}
  await load($)
}

const seenKey = (t: Task) => `${t.id}|${t.doneAt ?? ''}`

// 完了の行をファイルから消す（2026-12-10）：既読を押した行と、完了から DONE_KEEP_DAYS 日たった行。
// 完了の行はパネルで知らせるためだけの物で、ほかで使わない。ファイルが大きくならないように消す
// 日数は設定（keepDays）で変えられる。既定は 30 日。完了の行が DONE_MAX の 95% を超えたら、古い物から消す
let DONE_KEEP_DAYS = 30
const DONE_MAX = 5000
async function pruneDone($: EngineInterface, drop: Set<string>): Promise<void> {
  try {
    const raw = JSON.parse(String(await $.fs.read(FILE)))
    const arr: Record<string, unknown>[] | undefined = Array.isArray(raw) ? raw : Array.isArray(raw?.tasks) ? raw.tasks : undefined
    if (!arr) return
    const now = await $.clock.now()
    let keep = arr.filter(r => {
      if (r?.status !== 'done') return true
      const key = String(r.id) + '|' + String(r.doneAt ?? '')
      if (drop.has(key)) return false
      const t = Date.parse(String(r.doneAt ?? ''))
      return !(Number.isFinite(t) && now - t > DONE_KEEP_DAYS * 86400000)
    })
    // 完了の行が上限の 95% を超えたら、完了した日の古い物から消して 95% にもどす
    const limit = Math.floor(DONE_MAX * 0.95)
    const done = keep.filter(r => r?.status === 'done')
    if (done.length > limit) {
      const at = (r: Record<string, unknown>) => { const t = Date.parse(String(r.doneAt ?? '')); return Number.isFinite(t) ? t : 0 }
      const old = new Set([...done].sort((a, b) => at(a) - at(b)).slice(0, done.length - limit))
      keep = keep.filter(r => !old.has(r))
    }
    if (keep.length === arr.length) return
    const out = Array.isArray(raw) ? keep : { ...raw, tasks: keep }
    await $.fs.write(FILE, JSON.stringify(out, null, 2))
  } catch {}
}

// 「既読」を押すと、今出ている完了を既読の印にする（次からは出ない）。印は $.store に残し、窓を開き直しても消えない
async function markSeen($: EngineInterface, list: Task[]): Promise<void> {
  const keys = list.map(seenKey)
  // ほかのセッションが付けた印も残すため、$.store の今の値に足す
  let held: string[] = []
  try { const v = await $.store.get('seen'); if (Array.isArray(v)) held = v.filter((x): x is string => typeof x === 'string') } catch {}
  // 今のファイルにある完了の印だけを残す（消えた行の印は捨てる。上限で古い印が押し出されて、また出てくることが無いように）
  const live = new Set((await read($, board)).tasks.filter(t => t.status === 'done').map(seenKey))
  for (const k of keys) live.add(k)
  const next = await update($, seen, v => [...new Set([...held, ...v, ...keys])].filter(k => live.has(k)))
  await $.store.set('seen', next)
  await pruneDone($, new Set(keys))
}

function visible(b: Board, now: number, hide: boolean, seenList: string[] = [], mineOnly = false): Task[] {
  const seenSet = new Set(seenList)
  const limit = b.doneHideMinutes * 60_000
  return b.tasks
    .filter(t => !mineOnly || !t.sessions || t.sessions.includes(MY_ID))
    .filter(t => {
      if (t.status !== 'done') return true
      if (seenSet.has(seenKey(t))) return false
      if (!hide) return true
      const at = t.doneAt ? Date.parse(t.doneAt) : NaN
      return Number.isFinite(at) && now - at < limit
    })
    .sort((a, b) => ORDER[a.status] - ORDER[b.status] || PRI_ORDER[a.priority ?? 'mid'] - PRI_ORDER[b.priority ?? 'mid'] || (b.pct ?? -1) - (a.pct ?? -1))
}

// ── 動いているかの自動判定 ──
// 各セッションは、道具を使うたび（20 秒に 1 回まで）に「今動いた」時刻を $.store（セッションどうしで共有の小さな JSON）へ書く。
// セッションの名前も、送るたびに届く題（session_title）を同じ所へ書く。パネルはそれを読んで、黄色と担当の名前を決める。
const ACT_PREFIX = 'act:'
const NAME_PREFIX = 'name:'
const ACT_EVERY = 20_000
const LIVE_MS = 60_000 // これ以内に動いていれば「動いている」（動いている間は 15 秒ごとに印を付けるので、止まれば 1 分ほどで分かる。12-06 利用者「リアルタイムで」）
const MANUAL_MS = 600_000 // 手で書いた active も、係がこれ以上止まっていれば黄色にしない
const STALE_MS = 30 * 60_000 // 対応中のまま、これ以上書きかわらなければ、くすませる
const FORGET_MS = 86_400_000 // 1 日動いていない記録は消す
let lastTouch = 0

/**
 * 裏の作業を待っている間か（2026-12-06 利用者「係は止まっている、は合ってるの？」）：
 * 係が全部のテストなどを裏で回して終わりを待つ間は、道具を使わないので「動いた印」が付かず、見張りが「止まっている」と誤って出した。
 * ターンの終わり（Stop）に、裏で動いている作業があれば、その間は 15 秒ごとに「動いた印」を付ける。次のターンの終わりで消える。長くても 3 時間まで
 */
let bgUntil = 0
/** セッションが今動いているか（session.state の busy）。長い道具の 1 回の間も、道具の印が付かないため */
let busy = false
const BG_MAX_MS = 3 * 60 * 60_000
async function touch($: EngineInterface): Promise<void> {
  if (MY_ID === '') return
  try {
    const now = await $.clock.now()
    if (now - lastTouch < ACT_EVERY) return
    lastTouch = now
    await $.store.set(ACT_PREFIX + MY_ID, now)
  } catch {}
}

async function saveName($: EngineInterface, title: unknown): Promise<void> {
  if (MY_ID === '' || typeof title !== 'string' || title.trim() === '') return
  try {
    const key = NAME_PREFIX + MY_ID
    if ((await $.store.get(key)) !== title.trim()) await $.store.set(key, title.trim())
  } catch {}
}

/** 共有の記録を読む：セッションごとの最後に動いた時刻と名前。古い記録はついでに消す */
async function readShared($: EngineInterface, now: number): Promise<{ act: Record<string, number>; names: Record<string, string>; bg: Record<string, number>; cur: Record<string, string> }> {
  const act: Record<string, number> = {}
  const names: Record<string, string> = {}
  const bg: Record<string, number> = {}
  const cur: Record<string, string> = {}
  try {
    for (const k of await $.store.keys()) {
      if (k.startsWith(ACT_PREFIX)) {
        const v = Number(await $.store.get(k))
        if (!Number.isFinite(v) || now - v > FORGET_MS) { try { await $.store.delete(k); await $.store.delete(NAME_PREFIX + k.slice(ACT_PREFIX.length)) } catch {} }
        else act[k.slice(ACT_PREFIX.length)] = v
      } else if (k.startsWith('bg:')) {
        const v = Number(await $.store.get(k))
        if (Number.isFinite(v) && v > now) bg[k.slice(3)] = v
        else if (Number.isFinite(v) && now - v > FORGET_MS) { try { await $.store.delete(k) } catch {} }
      } else if (k.startsWith(OK_PREFIX)) {
        // 相手のセッションがもう無い通知は、30 日で消す
        const v = (await $.store.get(k)) as Notice | undefined
        if (now - Number(v?.at ?? 0) > 30 * FORGET_MS) { try { await $.store.delete(k) } catch {} }
      } else if (k.startsWith(CUR_PREFIX)) {
        const v = await $.store.get(k)
        if (typeof v === 'string') cur[k.slice(CUR_PREFIX.length)] = v
      } else if (k.startsWith(NAME_PREFIX)) {
        const v = await $.store.get(k)
        if (typeof v === 'string') names[k.slice(NAME_PREFIX.length)] = v
      }
    }
  } catch {}
  return { act, names, bg, cur }
}

/** 行の中身が最後に変わった時刻（行に at があればそれ、無ければ中身の変化を見て覚える） */
const rowSig = (t: Task) => [t.status, t.pct ?? '', t.note ?? '', t.title].join('|')
async function trackRows($: EngineInterface, tasks: Task[], now: number): Promise<Record<string, number>> {
  let held: Record<string, { s: string; at: number }> = {}
  try {
    const v = await $.store.get('rowSeen')
    if (v && typeof v === 'object') held = v as Record<string, { s: string; at: number }>
  } catch {}
  const next: Record<string, { s: string; at: number }> = {}
  const out: Record<string, number> = {}
  let changed = false
  for (const t of tasks) {
    if (t.status !== 'doing') continue
    const sig = rowSig(t)
    const old = held[t.id]
    const at = old && old.s === sig ? old.at : now
    if (!old || old.s !== sig) changed = true
    next[t.id] = { s: sig, at }
    const own = t.at ? Date.parse(t.at) : NaN
    out[t.id] = Number.isFinite(own) ? own : at
  }
  if (changed || Object.keys(held).length !== Object.keys(next).length) { try { await $.store.set('rowSeen', next) } catch {} }
  return out
}

/** 黄色にするか：対応中で、受け持つ係（worker、無ければ session）が今動いていれば */
const bare = (id: string) => id.replace(/^local_/, '')
export function isLive(t: Task, b: Board, now: number): boolean {
  if (t.status !== 'doing') return false
  const ids = rowIds(t)
  if (ids.length === 0 || b.act === undefined) return t.active === true
  return litRows(b, now).has(t.id)
}
/** 行を受け持つセッション：係（worker）がいれば係だけ、いなければ立てたセッション */
const rowIds = (t: Task) => (t.workers && t.workers.length > 0 ? t.workers : t.sessions ?? []).map(bare)
/**
 * 黄色の行：今ターン中（動いた印が 1 分以内）のセッション 1 つにつき、行は 1 つだけ（2026-12-13 利用者「黄色は今まさに動いている。6 件も同時に動いているわけない」）。
 * そのセッションの今の行（cur）が受け持ちにあればそれ、無ければ受け持ちのうち最後に書きかわった行
 */
export function litRows(b: Board, now: number): Set<string> {
  const out = new Set<string>()
  const doing = b.tasks.filter(t => t.status === 'doing')
  for (const [sid, at] of Object.entries(b.act ?? {})) {
    if (now - at >= LIVE_MS) continue
    const mine = doing.filter(t => rowIds(t).includes(sid))
    if (mine.length === 0) continue
    const cur = b.cur?.[sid]
    const pick = mine.find(t => t.id === cur) ?? [...mine].sort((x, y) => (b.rowAt?.[y.id] ?? 0) - (b.rowAt?.[x.id] ?? 0))[0]!
    out.add(pick.id)
  }
  return out
}
/** 対応中のまま長く書きかわっていない（黄色の物はくすませない） */
function isStale(t: Task, b: Board, now: number): boolean {
  const at = b.rowAt?.[t.id]
  return t.status === 'doing' && at !== undefined && now - at > STALE_MS
}
/** 担当の見出し：行の session からセッションの今の名前を引く。分からなければ owner の文字 */
// ── 一覧の見張り：直すべき行を見つける（15 秒ごとに読んだ一覧をそのまま使い、新しく読みこまない） ──
// 確認待ち（check）は利用者が見る・決める・答える物だけ。係や自分の作業に読める理由は引っかける
const WORK_NOTE = /係が|係の|係に|調べ中|調べている|作っている|作成中|直している|直し中|あとに回す|進めている|実装中|書いている|待ち合わせ中|(?:担当(?:のセッション|のエージェント)?|エージェント)が(?!.*(?:済|完了))|(?:調査|修正|更新|作業|対応|確認作業|検証|テスト)中(?![の止断])/
const normTitle = (x: string) => x.toLowerCase().replace(/[\s　・、。,.:：「」『』（）()【】\-〜~!！?？]/g, '')
function nearlySame(a: string, b: string): boolean {
  const x = normTitle(a), y = normTitle(b)
  if (x === '' || y === '') return false
  // 数字がちがえば別の題（例：5200へ と 5180へ）
  if ((x.match(/\d+/g) ?? []).join(',') !== (y.match(/\d+/g) ?? []).join(',')) return false
  if (x === y) return true
  if (Math.min(x.length, y.length) < 6 || Math.abs(x.length - y.length) > 2) return false
  // 字の差が 2 つまでなら「ほとんど同じ」
  const p = [...x], q = [...y]
  let prev = Array.from({ length: q.length + 1 }, (_, j) => j)
  for (let i = 1; i <= p.length; i++) {
    const cur = [i]
    for (let j = 1; j <= q.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (p[i - 1] === q[j - 1] ? 0 : 1))
    prev = cur
  }
  return prev[q.length]! <= 2
}
/** 行ごとの「直すべき理由」。done の行は見ない */
export function problems(b: Board, now: number): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const add = (id: string, why: string) => { const l = out.get(id) ?? []; if (!l.includes(why)) l.push(why); out.set(id, l) }
  const live = b.tasks.filter(t => t.status !== 'done')
  for (const t of live) {
    // 番待ち（ブラウザの番待ちなど）は対応中のまま置く決まり（2026-12-06）。note に「待ち」があれば見ない
    if (t.status === 'doing' && b.act !== undefined && !isLive(t, b, now) && !rowIds(t).some(id => (b.act?.[id] ?? 0) > now - LIVE_MS || (b.bg?.[id] ?? 0) > now) && !/待ち/.test(t.note ?? '')) {
      if (t.workers && t.workers.length > 0) add(t.id, '担当のセッションが停止中：動作の記録が無い（続ける予定なら、note に「〜待ち」の形で何を待つかを書く）')
      else add(t.id, '停止中の「対応中」：動作の記録が無い（続ける予定なら、note に「〜待ち」の形で何を待つかを書く）')
    }
    if (t.status === 'check' && t.note && WORK_NOTE.test(t.note)) add(t.id, '確認待ちは、利用者の確認・判断・回答が必要な行だけに使う（担当のセッションや自分の作業なら、対応中か未着手に変更する）')
  }
  for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) {
    const a = live[i]!, c = live[j]!
    if (nearlySame(a.title, c.title)) { add(a.id, '同じ題の行がある：1 行にまとめる'); add(c.id, '同じ題の行がある：1 行にまとめる') }
  }
  return out
}
const isMineRow = (t: Task) => MY_ID !== '' && [...(t.sessions ?? []), ...(t.workers ?? [])].some(id => id.replace(/^local_/, '') === MY_ID)
/** 添え書きに足す「直すべき行」：このセッションの行だけ。無ければ空 */
function fixText(b: Board, now: number): string {
  const probs = problems(b, now)
  const lines: string[] = []
  for (const t of b.tasks) {
    const why = probs.get(t.id)
    if (why && isMineRow(t)) lines.push(`- ${t.id}「${t.title}」（${LABEL[t.status]}）：${why.join('／')}`)
  }
  return lines.length === 0 ? '' : ['', '## 一覧の点検：修正が必要な行（このセッションの行。作業の前に修正する）', ...lines.slice(0, 10)].join(NL)
}

function ownerOf(t: Task, b: Board): string {
  for (const id of t.sessions ?? []) { const n = b.names?.[id.replace(/^local_/, "")]; if (n) return n }
  return t.owner ?? 'そのほか'
}

async function load($: EngineInterface): Promise<void> {
  // 「見た」の印と完了の表示の切りかえは、どのセッションでも同じにする：読み直すたびに $.store から取り直す（2026-12-08）
  try {
    const stored = await $.store.get('seen')
    if (Array.isArray(stored)) {
      const list = stored.filter((x): x is string => typeof x === 'string')
      const cur = await read($, seen)
      if (list.length !== cur.length || list.some((x, i) => x !== cur[i])) await update($, seen, () => list)
    }
    const pr = (await $.store.get('prefs')) as Record<string, unknown> | undefined
    if (pr && typeof pr === 'object' && typeof pr.autoHide === 'boolean' && pr.autoHide !== (await read($, autoHide))) {
      const v = pr.autoHide
      await update($, autoHide, () => v)
    }
  } catch {}
  let next: Board
  await resolveFile($)
  try {
    if (POINTER_BAD) throw new Error('pointer')
    await pruneDone($, new Set())
    next = parse(await $.fs.read(FILE))
    if (NEEDS_INIT || (await $.store.get('initDone')) !== true) await $.store.set('initDone', true)
    NEEDS_INIT = false
  } catch {
    next = { ...EMPTY, error: POINTER_BAD ? `${POINTER} の 1 行目が不正：.json のフルパスを指定` : '一覧のファイルの読み込み不可：' + FILE }
    // 場所の指定があるのに読めないのは、入れた直後ではなく指定の問題なので、最初の洗い出しは始めない
    if (FILE_POINTED || POINTER_BAD) NEEDS_INIT = false
    else if (!NEEDS_INIT && (await $.store.get('initDone')) !== true) {
      // 最初の洗い出しは 1 つのセッションだけが受け持つ（先に手を挙げたセッション）
      let mineClaim = (await $.store.get('initClaim')) === MY_ID
      if (!mineClaim) {
        try { mineClaim = (await $.store.set('initClaim', MY_ID, { ifVersion: 0 })).isSet } catch {}
      }
      if (mineClaim) {
        $.ui.toast('タスク管理：次の送信時に Claude が作業を洗い出し')
        NEEDS_INIT = true
      }
    }
  }
  const nowL = await $.clock.now()
  const shared = await readShared($, nowL)
  next = { ...next, act: shared.act, names: shared.names, bg: shared.bg, cur: shared.cur, rowAt: await trackRows($, next.tasks, nowL) }
  await update($, board, () => next)
  const shown = visible(next, await $.clock.now(), await read($, autoHide), await read($, seen), await read($, mine))
  const n = (s: TaskStatus) => shown.filter(t => t.status === s).length
  $.ui.status(`タスク 対応中${n('doing')}・確認待ち${n('check')}・保留${n('hold')}・未着手${n('todo')}`)
}

// /task-panel-mod で開くよう頼まれたが、描ける画面が無くて開けなかった印（画面がつながったら開き直す）
let wantOpen = false

/** パネルを開く。描けたら undefined、描けなければその理由を返す */
async function openPane($: EngineInterface): Promise<string | undefined> {
  try {
    const surfaces = await $.session.surfaces()
    const opened = await $.ui.open({ id: PANE, title: TITLE })
    if (!opened.isPlaced) return opened.reason
    if (surfaces.length === 0) return 'no-surface'
    return undefined
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

const TEXT_ROWS = 15
const TEXT_NOTE = 40
/** パネルを描けないときに返す、一覧の文字の形（状態ごとの件数と、対応中・確認待ち・保留の行） */
export function boardText(shown: Task[]): string {
  const n = (s: TaskStatus) => shown.filter(t => t.status === s).length
  const head = (['doing', 'check', 'hold', 'todo', 'done'] as const).map(s => `${LABEL[s]} ${n(s)}`).join('・')
  const rows = shown.filter(t => t.status === 'doing' || t.status === 'check' || t.status === 'hold')
  const cut = (x: string) => x.length > TEXT_NOTE ? x.slice(0, TEXT_NOTE - 1) + '…' : x
  const lines = rows.slice(0, TEXT_ROWS).map(t =>
    `・[${LABEL[t.status]}] ${t.title}${t.pct !== undefined ? ` ${t.pct}%` : ''}${t.note ? `（${cut(t.note)}）` : ''}`)
  if (rows.length > TEXT_ROWS) lines.push(`ほか ${rows.length - TEXT_ROWS} 件`)
  return [head, ...lines].join('\n')
}

async function ensureOpen($: EngineInterface): Promise<void> {
  try {
    const panes = await $.ui.panes()
    const isOpen = panes.some(p => p.id === PANE)
    if (!isOpen) await $.ui.open({ id: PANE, title: TITLE})
  } catch {}
}


/** 押した作業を、入力欄のカーソルの所に入れる（送りはしない） */
async function quote($: EngineInterface, t: Task): Promise<void> {
  const body = `【${LABEL[t.status]}・優先度${PRI_LABEL[t.priority ?? 'mid']}：${t.title}${t.pct !== undefined ? ` ${t.pct}%` : ''}${t.note ? `（${t.note}）` : ''}】`
  try {
    await $.prompt.fill({ text: `${await lead($)}${body}`, mode: 'insert' })
  } catch {}
}

/** 見出しを押すと、その状態の作業を全部まとめて入力欄に入れる */
/** 進み：% に合わせて、くすんだ朱から緑へなめらかに色が移る */
function pctColor(p: number): string {
  // 0% はくすんだ朱 → 50% 山吹 → 100% あざやかな緑へ、なめらかに移る（彩度も上がる）
  const t = Math.max(0, Math.min(100, p)) / 100
  const h = 15 + t * 110, sat = 0.3 + t * 0.5, l = 0.6
  const k = (n: number) => (n + h / 30) % 12
  const a = sat * Math.min(l, 1 - l)
  const f = (n: number) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))))
  return '#' + [f(0), f(8), f(4)].map(v => v.toString(16).padStart(2, '0')).join('')
}
/** 帯の中身：青＝使った分、黄の線＝経過、緑の線＝見込み（usage-pace と同じ見せ方） */
type BarPart = { w: number; fill: boolean; mark?: string }
function barParts(used: number, passed: number, proj: number | null): BarPart[] {
  const u = Math.max(0, Math.min(100, used))
  const marks: { at: number; color: string }[] = []
  if (Number.isFinite(passed)) marks.push({ at: Math.max(0, Math.min(100, passed)), color: '#e5c07b' })
  if (proj !== null) marks.push({ at: Math.max(0, Math.min(100, proj)), color: proj > 100 ? '#e06c75' : '#4ec96b' })
  marks.sort((a, b) => a.at - b.at)
  const out: BarPart[] = []
  let x = 0
  const run = (to: number) => {
    if (to <= x) return
    if (x < u) { const e = Math.min(u, to); out.push({ w: e - x, fill: true }); x = e }
    if (to > x) { out.push({ w: to - x, fill: false }); x = to }
  }
  for (const m of marks) { run(m.at); out.push({ w: 0, fill: false, mark: m.color }) }
  run(100)
  return out
}
/** コンテキストの帯に付ける、自動圧縮が始まる位置（上限に対する %）とトークン数の字 */
type AutoMark = { at: number; text: string }
/** 使用量の帯の太さ（印の縦線は上下に 3 ずつはみ出す） */
const BAR_H = 6
/** 帯（SVG）の高さ：上に経過、下に見込みの字を置く分を足す */
export const meterH = (passed: number, proj: number | null, auto: AutoMark | null = null) => (Number.isFinite(passed) ? 14 : 0) + BAR_H + 6 + (proj !== null || auto !== null ? 14 : 0)
/** 印の位置に矢印と字を付ける：左半分では印の右へ、右半分では印の左へ伸ばし、帯の外に出さない */
function markText(x: number, y: number, arrow: string, text: string, color: string, width: number): string {
  const isLeft = x < width / 2
  const at = isLeft ? Math.max(0, x - 5) : Math.min(width, x + 5)
  return `<text x="${at.toFixed(1)}" y="${y}" text-anchor="${isLeft ? 'start' : 'end'}" fill="${color}">${isLeft ? arrow + text : text + arrow}</text>`
}
/** 使用量の帯（SVG。usage-pace と同じ見せ方）：青＝使った分、上の ▼＝経過、下の ▲＝見込み（100% 超えは赤で右端）。コンテキストは下の ▲＝自動圧縮の位置 */
export function meterSvg(used: number, passed: number, proj: number | null, width: number, auto: AutoMark | null = null): string {
  const x = (v: number) => (Math.max(0, Math.min(100, v)) / 100) * width
  const tick = (v: number) => Math.max(0, Math.min(width - 2, x(v) - 1)).toFixed(1)
  const h = meterH(passed, proj, auto)
  const top = Number.isFinite(passed) ? 17 : 3
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${h}" width="${width}" height="${h}" font-family="Segoe UI, system-ui, sans-serif" font-size="11">`,
    `<rect x="0" y="${top}" width="${width}" height="${BAR_H}" rx="3" fill="#80808040"/>`,
    `<rect x="0" y="${top}" width="${x(used).toFixed(1)}" height="${BAR_H}" rx="3" fill="${used >= 100 ? '#e06c75' : '#4a90d9'}"/>`,
  ]
  if (Number.isFinite(passed)) {
    out.push(`<rect x="${tick(passed)}" y="${top - 3}" width="2" height="${BAR_H + 6}" fill="#d19a3a"/>`)
    out.push(markText(x(passed), 10, '▼', `経過 ${passed}%`, '#d19a3a', width))
  }
  if (proj !== null) {
    const color = proj > 100 ? '#e06c75' : '#3fae5a'
    out.push(`<rect x="${tick(proj)}" y="${top - 3}" width="2" height="${BAR_H + 6}" fill="${color}"/>`)
    out.push(markText(x(proj), top + BAR_H + 13, '▲', `見込み ${proj}%`, color, width))
  }
  if (auto !== null) {
    out.push(`<rect x="${tick(auto.at)}" y="${top - 3}" width="2" height="${BAR_H + 6}" fill="#e07830"/>`)
    out.push(markText(x(auto.at), top + BAR_H + 13, '▲', `自動圧縮 ${auto.text}`, '#e07830', width))
  }
  out.push('</svg>')
  return out.join('')
}
/** 下線バーの形の行の頭：状態の色の線と、優先度のマス */
const LINE_W = 3
const HEAD_H = 22 // 行（題とバーで約 24）より少し低くし、上下の行の頭と離す
export function headSvg(status: TaskStatus, pri: Priority | undefined, dim: boolean): string {
  const w = LINE_W + (pri ? PRI_W : 0)
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${HEAD_H}" width="${w}" height="${HEAD_H}"${dim ? ' opacity="0.6"' : ''}>`,
    pri ? `<rect x="${LINE_W}" width="${PRI_W}" height="${HEAD_H}" fill="${PRI_FILL[pri]}"/>` : '',
    `<rect width="${LINE_W}" height="${HEAD_H}" fill="${COLOR[status]}"/>`,
    pri ? `<text x="${LINE_W + PRI_W / 2}" y="15" text-anchor="middle" font-family="Segoe UI, Yu Gothic UI, system-ui, sans-serif" font-size="11" font-weight="600" fill="#ffffff" stroke="#000000" stroke-opacity="0.65" stroke-width="2" stroke-linejoin="round" paint-order="stroke">${PRI_LABEL[pri]}</text>` : '',
    '</svg>',
  ].join('')
}
/** 下線バーの塗りの色。完了は灰に寄せて薄く見せる */
export function underColor(pct: number, dim: boolean): string {
  const c = pctColor(pct)
  if (!dim) return c
  return '#' + [1, 3, 5].map(i => Math.round((parseInt(c.slice(i, i + 2), 16) + 0x70) / 2).toString(16).padStart(2, '0')).join('')
}
/** 優先度と進捗率の列：左に優先度のマス、右にバーと数字（% なし）を 1 つの絵にまとめる。明るい画面でも読めるよう、白い字に暗い縁を付ける */
const PCT_W = 32
const PRI_W = 16
const PRI_FILL: Record<Priority, string> = { high: '#d0505a', mid: '#80808090', low: '#3a7bc8' }
/** pct：null は列を出さない、undefined は進捗率の無い行（枠だけ）。pri：無ければ優先度のマスを出さない */
export function badgeSvg(pct: number | null | undefined, pri: Priority | undefined, dim: boolean): string {
  const x0 = pri ? PRI_W : 0
  const w = x0 + (pct === null ? 0 : PCT_W)
  const p = Math.max(0, Math.min(100, pct ?? 0))
  const label = (x: number, text: string) => `<text x="${x}" y="10.8" text-anchor="middle" font-family="Segoe UI, Yu Gothic UI, system-ui, sans-serif" font-size="11" font-weight="600" fill="#ffffff" stroke="#000000" stroke-opacity="0.65" stroke-width="2" stroke-linejoin="round" paint-order="stroke">${text}</text>`
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} 14" width="${w}" height="14"${dim ? ' opacity="0.6"' : ''}>`,
    `<clipPath id="c"><rect x="0.5" y="0.5" width="${w - 1}" height="13" rx="2.5"/></clipPath>`,
    '<g clip-path="url(#c)">',
    `<rect width="${w}" height="14" fill="#80808030"/>`,
    pri ? `<rect width="${PRI_W}" height="14" fill="${PRI_FILL[pri]}"/>` : '',
    pct !== null && p > 0 ? `<rect x="${x0}" width="${(PCT_W * p / 100).toFixed(1)}" height="14" fill="${pctColor(p)}"/>` : '',
    '</g>',
    `<rect x="0.5" y="0.5" width="${w - 1}" height="13" rx="2.5" fill="none" stroke="#80808080" stroke-width="1"/>`,
    pri ? label(PRI_W / 2, PRI_LABEL[pri]) : '',
    typeof pct === 'number' ? label(x0 + PCT_W / 2, String(p)) : '',
    '</svg>',
  ].join('')
}
async function quoteAll($: EngineInterface, s: TaskStatus, list: Task[]): Promise<void> {
  try {
    const lines = list.map(t => `・${t.title}${t.pct !== undefined ? ` ${t.pct}%` : ''}${t.note ? `（${t.note}）` : ''}`).join(NL)
    await $.prompt.fill({ text: `${await lead($)}【${LABEL[s]} ${list.length}件】${NL}${lines}${NL}`, mode: 'insert' })
  } catch {}
}

// ── 置き場に合わせた並べ方 ──
// 下のペインや入力欄の上のように横長のときは、左に作業の一覧・右に使用量を置き、一覧は何列かに分ける
const WIDE_MIN_COLS = 100 // これ以上の幅で
const WIDE_RATIO = 3 // 幅が高さのこの倍以上なら横長
const USAGE_COLS = 40 // 横長のときの使用量の列の幅
const GROUP_MIN_COLS = 48 // 一覧の 1 列の最小の幅
const COL_GAP = 2
export type Layout = { wide: boolean; usageCols: number; listCols: number; nCol: number; colW: number }
export function layoutOf(cols: number, rows: number, groups: number, withUsage = true): Layout {
  const wide = cols >= WIDE_MIN_COLS && rows > 0 && cols >= rows * WIDE_RATIO
  if (!wide) return { wide, usageCols: cols, listCols: cols, nCol: 1, colW: cols }
  const listCols = withUsage ? Math.max(GROUP_MIN_COLS, cols - USAGE_COLS - COL_GAP) : cols
  const nCol = Math.max(1, Math.min(Math.max(1, groups), Math.floor((listCols + COL_GAP) / (GROUP_MIN_COLS + COL_GAP))))
  const colW = Math.floor((listCols - (nCol - 1) * COL_GAP) / nCol)
  return { wide, usageCols: USAGE_COLS, listCols, nCol, colW }
}

/** 見込み：今のペースのままリセットまで使ったときの % （usage-pace と同じ考え方：使用 ÷ 経過） */
function projection(pct: number, passed: number): number | null {
  return Number.isFinite(passed) && passed >= 0.1 ? Math.round((pct / passed) * 100) : null
}


// ── 自動で行を動かす（2026-12-13 利用者「完全自動に」） ──
// 係のセッションのターンの始まり・終わり・コミットで、受け持ちの行を書きかえる。
// 書くときは毎回読み直し、変える行・欄だけを変え、版（ifVersion）を確かめて書く（同時に書いても壊れない）
const CUR_PREFIX = 'cur:'
/** まとめ役（止めずに続けさせない）・続けさせる回数の上限 */
const BOSS_IDS = ['b532b92d-ade4-47c1-b846-b49c8ec32ff7']
const KEEP_MAX = 3
/** 設定 keepGoing：係を途中で止めない仕組みを使うか（既定はオフ。まとめ役の id が上の決め打ちのため） */
let KEEP_ON = false
const KEEP_TEXT = '停止せずに、残りの作業を最後まで続ける。途中の報告は送ってよい（利用者への質問がある・答え待ち・全部完了のどれかなら、そう書いて終了してよい）'
/**
 * ターンを終えようとした係を続けさせるか：受け持つ対応中の行があり、最後の文が「続きがある」言い方の時。
 * 同じ係で続けさせるのは、利用者や まとめ役から次の文が来るまでに KEEP_MAX 回まで
 */
async function keepGoing($: EngineInterface, last: string | undefined): Promise<string | undefined> {
  if (!KEEP_ON || MY_ID === '' || BOSS_IDS.includes(MY_ID) || !last || !shouldContinue(last)) return undefined
  const rows = await rowsNow($)
  if (!rows.some(r => r.status === 'doing' && workersOf(r).includes(MY_ID))) return undefined
  const key = 'keep:' + MY_ID
  const n = Number((await $.store.get(key).catch(() => 0)) ?? 0) || 0
  if (n >= KEEP_MAX) return undefined
  try { await $.store.set(key, n + 1) } catch { return undefined }
  return KEEP_TEXT
}
/** 書き忘れの点検の文（2026-12-18） */
const DELEGATE_TEXT = 'タスク管理：ほかのセッションかエージェントに作業を依頼したが、一覧（自分の session の行）に、その作業の行が見当たらない。行を追加するか、依頼した作業の行の worker に依頼先の id（local_…）を追加し、note を更新する'
const REPORT_TEXT = 'タスク管理：報告かペイントの回答を受け取ったが、自分の行が更新されていない。終了する前に、関係する行の status・pct・note（何が済んで、次に何を待つか）を更新する'
/** 報告を受けた番の、始まりの自分の行の印（無ければ点検しない） */
let reportSig: string | undefined
/** 設定 checkReport：報告を受けた番の点検を使うか（既定はオフ） */
let REPORT_ON = false
/** 今の行が このターンで新しく決まったか（添え書きは その時だけ付ける） */
let lastNew = false
async function mutate($: EngineInterface, fn: (r: Row) => Row | undefined): Promise<boolean> {
  for (let i = 0; i < 5; i++) {
    try {
      const st = await $.fs.stat(FILE)
      const text = String(await $.fs.read(FILE))
      const out = patchText(text, fn, new Date(await $.clock.now()).toISOString())
      if (out === undefined) return false
      if (st.version === undefined) { await $.fs.write(FILE, out); return true }
      const r = await $.fs.write(FILE, out, { ifVersion: st.version })
      if (r.isSet) return true
    } catch {}
  }
  return false
}
// ── 確認済み：確認待ちの行を利用者がパネルで完了へ移し、担当のセッションの次の発言時に 1 回だけ伝える ──
// 通知は一覧の行と別に $.store へ置く（「既読」で行が消えても伝わるように）。セッションと行ごとに 1 件
const OK_PREFIX = 'ok:'
type Notice = { kind: 'ok' | 'undo'; id: string; title: string; at: number }
const okKey = (sid: string, id: string) => `${OK_PREFIX}${sid}:${id}`
/** 伝える相手：行を立てたセッションと担当のセッション。どちらも無ければ、押したセッション */
const tellIds = (t: Task) => {
  const ids = [...new Set([...(t.sessions ?? []), ...(t.workers ?? [])].map(bare))]
  return ids.length > 0 ? ids : MY_ID !== '' ? [bare(MY_ID)] : []
}
async function setConfirmed($: EngineInterface, t: Task, ok: boolean): Promise<void> {
  const now = await $.clock.now()
  const iso = new Date(now).toISOString()
  const done = await mutate($, r => rowId(r) !== t.id ? undefined : ok ? confirmRow(r, iso) : unconfirmRow(r, iso))
  if (!done) {
    $.ui.toast(`更新不可：${t.title}`)
    await load($)
    return
  }
  for (const sid of tellIds(t)) {
    const key = okKey(sid, t.id)
    try {
      // まだ伝えていない確認済みを戻したときは、通知を取り消すだけにする
      const held = (await $.store.get(key)) as Notice | undefined
      if (!ok && held?.kind === 'ok') await $.store.delete(key)
      else await $.store.set(key, { kind: ok ? 'ok' : 'undo', id: t.id, title: t.title, at: now } satisfies Notice)
    } catch {}
  }
  await load($)
}
/** このセッションへの、まだ伝えていない通知 */
async function noticesFor($: EngineInterface): Promise<{ keys: string[]; text: string }> {
  const keys: string[] = []
  const lines: string[] = []
  if (MY_ID === '') return { keys, text: '' }
  try {
    const pre = `${OK_PREFIX}${bare(MY_ID)}:`
    for (const k of await $.store.keys()) {
      if (!k.startsWith(pre)) continue
      const n = (await $.store.get(k)) as Notice | undefined
      if (!n || typeof n !== 'object') continue
      keys.push(k)
      lines.push(`- ${n.id}「${n.title}」：${n.kind === 'ok' ? '確認済み（完了に変更済み）' : '確認済みの取り消し（確認待ちに変更済み）'}`)
    }
  } catch {}
  if (lines.length === 0) return { keys, text: '' }
  return { keys, text: ['', '## 利用者がパネルで変更した行', ...lines, '確認済みの行は利用者の確認が終わっている。確認を再度求めず、行を確認待ちに戻さない。確認済みは内容の確認だけを表し、push・公開・削除など別の操作の許可には使わない。'].join(NL) }
}

async function rowsNow($: EngineInterface): Promise<Row[]> {
  try {
    const raw = JSON.parse(String(await $.fs.read(FILE))) as unknown
    const arr = Array.isArray(raw) ? raw : (raw as Row)?.tasks
    return Array.isArray(arr) ? (arr as Row[]) : []
  } catch { return [] }
}
const ownedBy = (r: Row, me: string) => {
  const s = r.session
  const list = typeof s === 'string' ? [s] : Array.isArray(s) ? s : []
  return list.some(x => typeof x === 'string' && x.replace(/^local_/, '') === me)
}
/** 言葉で当てる時の候補：まとめ役が立てた行と、自分が係の行（ほかの人の行は選ばない） */
const guessPool = (rows: Row[]) => rows.filter(r => workersOf(r).includes(MY_ID) || BOSS_IDS.some(b => ownedBy(r, b)))
/** ターンの始まり：今の行を決め、対応中にする。決めた行の id を返す */
async function autoStart($: EngineInterface, text: string): Promise<string | undefined> {
  if (MY_ID === '') return undefined
  const rows = await rowsNow($)
  const held = (await $.store.get(CUR_PREFIX + MY_ID).catch(() => undefined)) as string | undefined
  // 自分が立てた行（session が自分）で、係でもない物は、まとめ役の行なのでさわらない
  const hints = taskIdsIn(text).filter(id => { const r = rows.find(x => String(x.id) === id); return r !== undefined && (!ownedBy(r, MY_ID) || workersOf(r).includes(MY_ID)) })
  let id = pickCurrent(rows, MY_ID, hints, typeof held === 'string' ? held : undefined)
  // 印が無い頼み：まとめ役の行か自分の受け持つ行から、文の言葉で当てる
  if (id === undefined && hints.length === 0) id = guessRow(guessPool(rows), text)
  if (id === undefined) return undefined
  const r = rows.find(x => String(x.id) === id)
  if (r && ownedBy(r, MY_ID) && !workersOf(r).includes(MY_ID)) return undefined
  try { await $.store.set(CUR_PREFIX + MY_ID, id) } catch {}
  lastNew = id !== held
  const iso = new Date(await $.clock.now()).toISOString()
  await mutate($, row => String(row.id) === id ? startRow(row, MY_ID, iso) : undefined)
  return id
}
/** コミット：[task:id] の行か、今の行に、コミット番号と要約を入れる */
async function autoCommit($: EngineInterface, command: string, stdout: string): Promise<void> {
  const c = parseCommit(stdout)
  if (!c) return
  const rows = await rowsNow($)
  let ids = taskIdsIn(command + NL + stdout).filter(id => rows.some(r => String(r.id) === id))
  if (ids.length === 0 && MY_ID !== '') {
    const cur = await $.store.get(CUR_PREFIX + MY_ID).catch(() => undefined)
    if (typeof cur === 'string') ids = [cur]
  }
  if (ids.length === 0) { const g = guessRow(guessPool(rows), c.subject); if (g) ids = [g] }
  if (ids.length === 0) return
  const iso = new Date(await $.clock.now()).toISOString()
  await mutate($, row => ids.includes(String(row.id)) ? commitRow(row, c, iso) : undefined)
}

export const register: Register = (on, options) => {
  const f = typeof options?.file === 'string' ? options.file.trim() : ''
  FILE = f !== '' ? f : DEFAULT_FILE
  FILE_FIXED = f !== ''
  FILE_POINTED = false
  POINTER_BAD = false
  const kd = Number(options?.keepDays)
  DONE_KEEP_DAYS = Number.isFinite(kd) && kd > 0 ? kd : 30
  KEEP_ON = options?.keepGoing === true
  REPORT_ON = options?.checkReport === true
  // 利用者が送るたびに、見えない添え書きで頼みを渡す（最初だけは洗い出しの頼み、ふだんは一覧に書く頼み）
  // システムプロンプトは既にある会話では作り直されないため、送るたびに付ける形にしている
  on('prompt.submit', async ($, e, next) => {
    if (e.command) return next(e)
    let cur: string | undefined
    try { cur = await autoStart($, e.text) } catch {}
    if (MY_ID !== '') { try { await $.store.delete('keep:' + MY_ID) } catch {} }
    // 報告・ペイントの答えを受けた番：自分の行の今の中身を覚え、終わりに比べる
    reportSig = undefined
    if (REPORT_ON && MY_ID !== '' && isReportTurn(e.text)) { try { reportSig = mySig(await rowsNow($), MY_ID) } catch {} }
    const auto = cur && lastNew ? `${NL}- 今の行は ${cur}（終わったら done にする。コミットのメッセージに [task:${cur}] を入れる）` : ''
    const note = NEEDS_INIT ? firstRunText() : keepText() + auto + fixText(await read($, board), await $.clock.now())
    const told = await noticesFor($)
    try { if (cur) await load($) } catch {}
    const r = await next({ ...e, context: [...(e.context ?? []), note + told.text] })
    for (const k of told.keys) { try { await $.store.delete(k) } catch {} }
    return r
  })

  on('session.start', async ($, e, next) => {
    try { await $.command.register({ name: 'task-panel-mod', description: 'タスク管理パネルの表示' }) } catch {}
    try { MY_ID = await $.session.id() } catch {}
    await loadPrefs($)
    try { await load($) } catch {}
    await measure($)
    $.clock.every(60_000, async () => { await measureLimit($) })
    $.clock.every(15_000, async () => {
      // （裏の作業の 期限は 共有の 記録に 置く：プラグインを 読み直しても 消えない）
      if (bgUntil === 0 && MY_ID !== '') bgUntil = Number((await $.store.get('bg:' + MY_ID).catch(() => 0)) ?? 0) || 0
      if (busy) await touch($)
      await load($)
    })
    await ensureOpen($)
    return next(e)
  })

  // 動いた印：道具を使うたび（20 秒に 1 回まで）。待たずに先へ流すので、道具の速さは変わらない
  on('tool.call', async ($, e, next) => {
    void touch($)
    // 係への依頼（start_session・SendMessage・Agent）：一覧に その係の行が無ければ、書くよう添える（止めない）
    if (isDelegateTool(e.tool) && MY_ID !== '') {
      const ran = await next(e)
      try {
        if (missingDelegateRow(await rowsNow($), MY_ID, delegateTargets(e as unknown as Record<string, unknown>), await $.clock.now()) && !('deny' in ran && ran.deny)) {
          return { ...ran, context: [...(('context' in ran && ran.context) || []), DELEGATE_TEXT] } as typeof ran
        }
      } catch {}
      return ran
    }
    if (e.tool !== 'Bash' || !isCommitCmd(String((e as { command?: unknown }).command ?? ''))) return next(e)
    const ran = await next(e)
    try {
      const out = (ran as { result?: { stdout?: unknown }; isError?: boolean })
      if (out.isError !== true && typeof out.result?.stdout === 'string') { await autoCommit($, String((e as { command?: unknown }).command), out.result.stdout); await load($) }
    } catch {}
    return ran
  })
  // セッションの名前：送るたび・始まるときに届く題を覚える（名前を変えたら、次に送ったときに替わる）
  on('classic.UserPromptSubmit', async ($, e, next) => {
    void touch($)
    await saveName($, e.session_title)
    return next(e)
  })
  // 動いている・待っている・止まっているの 切りかわり：動き出したら すぐ 印を 付ける
  on('session.state', async ($, e, next) => {
    busy = e.status === 'busy'
    if (busy) void touch($)
    return next(e)
  })
  // ターンの終わり：裏で動いている作業（テスト・係など）があれば、それが終わるまで「動いている」とみなす
  on('classic.Stop', async ($, e, next) => {
    const bg = (e.background_tasks ?? []).filter(t => /run|pend/i.test(t.status))
    bgUntil = bg.length > 0 ? (await $.clock.now()) + BG_MAX_MS : 0
    if (MY_ID !== '') { try { if (bgUntil > 0) await $.store.set('bg:' + MY_ID, bgUntil); else await $.store.delete('bg:' + MY_ID) } catch {} }
    // 係が「次に…」と言って止まろうとしたら、止めずに続けさせる（裏の作業を待つ時は続けさせない）
    // 報告を受けた番で、自分の行が 1 つも書きかわっていなければ、終わる前に一言を最新にさせる（1 回だけ）
    if (reportSig !== undefined && MY_ID !== '') {
      const before = reportSig
      reportSig = undefined
      try { if (mySig(await rowsNow($), MY_ID) === before) { const r = await next(e); return { ...r, block: REPORT_TEXT } } } catch {}
    }
    if (bg.length === 0) {
      try { const why = await keepGoing($, e.last_assistant_message); if (why) { const r = await next(e); return { ...r, block: why } } } catch {}
    }
    if (bgUntil === 0) bgUntil = -1
    return next(e)
  })
  on('classic.SessionStart', async ($, e, next) => {
    await saveName($, e.session_title)
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    await update($, usage, v => ({
      ...v,
      limits: e.rateLimits.map(r => ({ kind: r.kind, pct: r.percentUsed, resetsAt: r.resetsAt })),
      ctx: e.context.percent ?? 0,
      ctxTokens: e.context.tokens ?? 0,
      ctxWindow: e.context.window,
    }))
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    await ensureOpen($)
    return next(e)
  })

  on('command.run', { command: 'task-panel-mod' }, async $ => {
    await load($)
    const why = await openPane($)
    if (why === undefined) return { text: 'タスク管理パネルを表示' }
    // 描ける画面が無い（リモートコントロールの先など）：開くのを覚えておき、一覧を文字で返す
    wantOpen = true
    const b = await read($, board)
    const shown = visible(b, await $.clock.now(), await read($, autoHide), await read($, seen), await read($, mine))
    return { text: `タスク管理パネルの表示不可（${why}）\n${boardText(shown)}`, isTextDisplayOnly: true }
  })

  // 画面がつながったら、開くよう頼まれていたパネルを開き直す
  on('session.attach', async ($, e, next) => {
    const r = await next(e)
    if (wantOpen && (await openPane($)) === undefined) wantOpen = false
    return r
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const table = $.ui.resolve(e)
    const { Box, Text, Button, Progress } = table
    const Svg = 'Svg' in table ? table.Svg : undefined
    const pp = e.props as { bodyColumns?: number; scroll?: { bodyRows?: number } }
    const bodyCols = pp.bodyColumns ?? 40
    const bodyRows = pp.scroll?.bodyRows ?? 0
    const b = await read($, board)
    const showNote = await read($, open)
    const isPri = await read($, showPri)
    const isHide = await read($, autoHide)
    const isMine = await read($, mine)
    const isPct = await read($, showPct)
    const isCount = await read($, showCount)
    const isUnderOn = await read($, underBar)
    const isUnder = isUnderOn && Svg !== undefined && (isPri || isPct)
    const isUsage = await read($, showUsage)
    const cols = showNote || isPri || isPct
    const shown = visible(b, await $.clock.now(), await read($, autoHide), await read($, seen), await read($, mine))
    // 題の列の幅：今出ている題のうち、いちばん長い物に合わせる（全角は 2 マス）
    const cells = (x: string) => [...x].reduce((n, c) => n + (c.charCodeAt(0) > 255 ? 1.45 : 0.8), 0)
    const titleW = Math.ceil(Math.max(0, ...shown.map(t => cells(t.title)))) + 2
    const groups = (['doing', 'check', 'hold', 'todo', 'done'] as TaskStatus[])
      .map(s => ({ s, list: shown.filter(t => t.status === s) }))
      .filter(g => g.list.length > 0)
    // セッション別：上の段のセッションの名前ごとにまとめる（名前の無い作業は「そのほか」）
    const isBySes = await read($, bySession)
    const foldList = await read($, folded)
    const owners: string[] = []
    for (const t of shown) { const o = ownerOf(t, b); if (!owners.includes(o)) owners.push(o) }
    const sgroups = owners.map(o => ({ o, list: shown.filter(t => ownerOf(t, b) === o) }))
    const nowR = await $.clock.now()
    const lay = layoutOf(bodyCols, bodyRows, isBySes ? sgroups.length : groups.length, isUsage)
    const svgW = Math.round(Math.max(200, Math.min(720, lay.usageCols * 7)))
    // 「確認済み」「戻す」の幅。メモを出しているときは、メモの分の幅を使う
    // 進捗率の列があれば、バーにマウスを重ねた間だけバーの上に出す。重ねる操作の無いモバイルでは、いつも出す
    const okOver = isPct && e.surface !== 'mobile'
    const okButton = (t: Task) => (
      <Button key={(t.confirmed ? 'undo-' : 'ok-') + t.id} plain onPress={() => setConfirmed($, t, !t.confirmed)}>
        <Text color={okOver ? '#ffffff' : '#4a90d9'} size="caption">{t.confirmed ? '戻す' : '確認済み'}</Text>
      </Button>
    )
    const okW = okOver ? 0 : shown.some(t => t.status === 'check') ? 10 : shown.some(t => t.confirmed) ? 6 : 0
    // 1 行の題の幅：右の列（優先度・進捗率・メモ）の分を残して、列の幅に収める
    const restW = isUnder ? (isPri ? 3 : 1) + (showNote ? 13 : okW) : (isPri || isPct ? 2 : 0) + (isPri ? (Svg ? 2 : 3) : 0) + (isPct ? (Svg ? 5 : 3) : 0) + (showNote ? 13 : okW)
    const rowTitleW = Math.min(titleW + 5, Math.max(12, lay.colW - restW))


    // 欄に収まらない題・メモは、マウスを重ねた間だけ行の下に全文を出す（字の幅は概算なので、切れそうな物には広めに出す）
    // key 付きの箱の中に置く。下の行に隠れないよう、一覧は下の行から順に書いて逆向きに並べる（後に書いた物ほど手前に描かれる）
    const TIP_BG = '#2b3040'
    const isHover = e.surface !== 'mobile'
    const noteW = lay.colW - rowTitleW - restW + (showNote ? 13 : 0) - 1
    const isCut = (text: string, w: number) => isHover && cells(text) * 1.1 > w
    // メモは、字の頭をメモの頭とそろえ（余白 1 マスの分だけ左から）、メモの欄の幅で折り返す
    const tip = (text: string, at: 'title' | 'note') => (
      <Box position="absolute" top={at === 'note' ? 1.05 : 1.2} left={at === 'note' ? -1 : 0} right={at === 'note' ? 0 : undefined} width={at === 'note' ? undefined : Math.max(10, Math.min(lay.colW - 4, Math.ceil(cells(text) * 1.15) + 3))} paddingX={1} backgroundColor={TIP_BG} display="none" hover={{ display: 'flex' }}>
        <Text color="#f2f2f2" size="footnote" wrap="wrap">{text}</Text>
      </Box>
    )

    // 上の段：状態ごとの件数。入力欄の上の 1 行と同じ形・同じ大きさにする
    const cnt = (st: TaskStatus) => shown.filter(t => t.status === st).length
    const pills = (
      <Box flexDirection="row" gap={2} alignItems="center">
        {(['doing', 'check', 'hold', 'todo'] as TaskStatus[]).map(st => (
          <Box key={'pb-' + st}>
            <Button key={'pn-' + st} plain hover={{ underline: true }} onPress={() => quoteAll($, st, shown.filter(t => t.status === st))}>
              <Text size="footnote">
                <Text color={COLOR[st]} weight="bold">{String(cnt(st))}</Text>
                <Text dimColor> {LABEL[st]}</Text>
              </Text>
            </Button>
          </Box>
        ))}
        <Text key="rest" size="footnote">
          <Text color="#4a90d9" weight="bold">{String(cnt('doing') + cnt('check') + cnt('hold') + cnt('todo'))}</Text>
          <Text dimColor> 残り</Text>
        </Text>
      </Box>
    )

    // 状態ごとのまとまり：見出しは色つき、行は 1 行（左に色の線・題は白・メモは右に薄く）
    const inOrder = <T,>(xs: T[]): T[] => (lay.wide ? xs : [...xs].reverse())
    const list = (
      <Box flexDirection={lay.wide ? 'row' : 'column-reverse'} justifyContent={lay.wide ? undefined : 'flex-end'} flexWrap={lay.wide ? 'wrap' : undefined} columnGap={lay.wide ? COL_GAP : undefined} rowGap={isBySes ? 'xs' : 1}>
        {shown.length === 0 && <Text dimColor size="footnote">作業なし</Text>}
        {inOrder((isBySes ? sgroups.map(sg => ({ key: 'o:' + sg.o, s: undefined as TaskStatus | undefined, o: sg.o, list: foldList.includes(sg.o) ? [] : sg.list, n: sg.list.length })) : groups.map(g => ({ key: g.s, s: g.s as TaskStatus | undefined, o: '', list: g.list, n: g.list.length })))).map((g, gi) => (
          <Box key={g.key} flexDirection="column-reverse" justifyContent="flex-end" width={lay.wide ? lay.colW : undefined} flexShrink={0}>
            {g.list.flatMap((t, i) => [
              (g.s === undefined && (i === 0 || g.list[i - 1]?.status !== t.status)) ? (
                <Box key={'sh-' + t.id} flexDirection="row" gap={1}>
                  <Button key={'sq-' + t.id} plain hover={{ underline: true }} onPress={() => quoteAll($, t.status, g.list.filter(x => x.status === t.status))}>
                    <Text color={COLOR[t.status]} size="footnote">{`  ${LABEL[t.status]} ${g.list.filter(x => x.status === t.status).length}`}</Text>
                  </Button>
                  {t.status === 'done' && !isHide && (
                    <Box key={'sseen-box-' + g.key}>
                      <Button key={'sseen-' + g.key} plain hover={{ underline: true }} onPress={() => markSeen($, g.list.filter(x => x.status === 'done'))}>
                        <Text color="#4a90d9" size="footnote">既読</Text>
                      </Button>
                    </Box>
                  )}
                </Box>
              ) : null,
              <Box key={t.id} flexDirection="row" gap={0} alignItems={isUnder ? 'center' : undefined}>
                {isUnder && Svg && (
                  <Box key={'head-' + t.id} flexShrink={0} alignSelf="flex-end">
                    <Svg source={headSvg(t.status, isPri ? t.priority ?? 'mid' : undefined, t.status === 'done')} width={LINE_W + (isPri ? PRI_W : 0)} height={HEAD_H} alt={isPri ? `優先度 ${PRI_LABEL[t.priority ?? 'mid']}` : LABEL[t.status]} />
                  </Box>
                )}
                <Box key={(isUnder ? 'pct-' : 'title-') + t.id} flexDirection="column" width={cols ? rowTitleW : t.status === 'check' || t.confirmed ? Math.max(12, lay.colW - okW) : undefined} flexGrow={cols || t.status === 'check' || t.confirmed ? 0 : 1} flexShrink={0}>
                  <Box flexDirection="row" alignItems="flex-end">
                  <Box flexGrow={1} flexShrink={1} width={isUnder && isPct ? rowTitleW - 4 : undefined}>
                  <Button key={"q-" + t.id} plain hover={{ underline: true }} onPress={() => quote($, t)}>
                    <Text wrap="truncate-end">
                      {!isUnder && <Text color={COLOR[t.status]}>▎</Text>}
                      <Text dimColor={t.status === 'done' || (!isLive(t, b, nowR) && isStale(t, b, nowR))} color={isLive(t, b, nowR) ? COLOR.doing : undefined} weight={isLive(t, b, nowR) ? 'semibold' : undefined}>{t.title}</Text>
                    </Text>
                  </Button>
                  </Box>
                  {isUnder && isPct && (
                    <Box key={'num-' + t.id} width={4} flexShrink={0} justifyContent="flex-end">
                      {t.pct !== undefined && <Text dimColor size="caption" tabular>{String(t.pct)}</Text>}
                    </Box>
                  )}
                  </Box>
                  {/* 1 マスの幅は画面の字で変わるので、絵でなく箱で描き、欄の幅に対する割合で塗る */}
                  {isUnder && isPct && (
                    <Box key={'under-' + t.id} flexDirection="row" width="100%" height={0.2} flexShrink={0} backgroundColor="promptBorder">
                      {t.pct !== undefined && t.pct > 0 && <Box width={`${Math.round(Math.min(100, t.pct))}%`} height={0.2} backgroundColor={underColor(t.pct, t.status === 'done')} />}
                    </Box>
                  )}
                  {/* 幅を決めておかないと、バーの幅で字が折り返す */}
                  {isUnder && okOver && (t.status === 'check' || t.confirmed) && (
                    <Box position="absolute" top={0} right={0} width={t.confirmed ? 5 : 8} justifyContent="center" backgroundColor="#1f4e79" display="none" hover={{ display: 'flex' }}>
                      {okButton(t)}
                    </Box>
                  )}
                  {isCut(t.title, rowTitleW - (isUnder ? (isPct ? 5 : 1) : 2)) && tip(t.title, 'title')}
                </Box>
                {!isUnder && (isPri || isPct) && (
                <Box key={'pct-' + t.id} flexDirection="row" marginLeft={1} flexShrink={0} alignItems="center">
                  {Svg ? (
                    <Svg source={badgeSvg(isPct ? t.pct : null, isPri ? t.priority ?? 'mid' : undefined, t.status === 'done')} width={(isPri ? PRI_W : 0) + (isPct ? PCT_W : 0)} height={14} alt={[isPri ? `優先度 ${PRI_LABEL[t.priority ?? 'mid']}` : '', isPct && t.pct !== undefined ? `進捗率 ${t.pct}%` : ''].filter(Boolean).join('・') || '進捗率なし'} />
                  ) : [
                    isPri ? <Box key="pri" width={3} flexShrink={0}><Text color={PRI_COLOR[t.priority ?? 'mid']} weight="semibold" dimColor={t.status === 'done'}>{PRI_LABEL[t.priority ?? 'mid']}</Text></Box> : null,
                    isPct ? <Box key="pct" width={3} flexShrink={0} justifyContent="flex-end">{t.pct !== undefined && <Text color={pctColor(t.pct)} weight="semibold" tabular>{String(t.pct)}</Text>}</Box> : null,
                  ]}
                  {/* 幅を決めておかないと、バーの幅で字が折り返す */}
                  {okOver && (t.status === 'check' || t.confirmed) && (
                    <Box position="absolute" top={0} left={0} width={t.confirmed ? 5 : 8} justifyContent="center" backgroundColor="#1f4e79" display="none" hover={{ display: 'flex' }}>
                      {okButton(t)}
                    </Box>
                  )}
                </Box>
                )}
                {/* メモは縮まらず右の物を押し出すので、ボタンはメモの前に置く */}
                {!okOver && (t.status === 'check' || t.confirmed) && (
                  <Box key={'okb-' + t.id} flexShrink={0} marginLeft={1}>
                    {okButton(t)}
                  </Box>
                )}
                {showNote && !isPri && !isPct && <Text dimColor>│ </Text>}
                {showNote && t.note && (
                  // 空白の字だけでは画面で詰まるので、余白で離す
                  // 幅 0 から残りの幅へ広げる（字の長さで広がって、パネルの外へ出ないように）
                  <Box key={'note-' + t.id} width={0} minWidth={0} flexGrow={1} flexShrink={1} marginLeft={isPri || isPct ? 1 : 0}>
                    <Box width="100%" overflow="hidden">
                      <Text dimColor size="footnote" wrap="truncate-end">{t.note}</Text>
                    </Box>
                    {isCut(t.note, noteW) && tip(t.note, 'note')}
                  </Box>
                )}
              </Box>,
            ]).reverse()}
            {g.s === undefined ? (
            // セッションの区切り：線と空きの行の代わりに、見出しの行を帯にする
            <Box key={'sbar-' + g.o} flexDirection="row" gap={1} paddingX={1} alignItems="center" backgroundColor={e.surface === 'terminal' ? 'userMessageBackground' : 'promptBorder'}>
              <Button key={'fold-' + g.o} plain hover={{ underline: true }} onPress={() => toggleFold($, g.o)}>
                <Text weight="semibold" size="footnote">{`${foldList.includes(g.o) ? '▸' : '▾'} ${g.o}`}</Text>
              </Button>
              <Text dimColor size="footnote">{g.n}</Text>
            </Box>
            ) : (
            <Box flexDirection="row" gap={1} marginBottom={0}>
              <Button key={"all-" + g.s} plain hover={{ underline: true }} onPress={() => quoteAll($, g.s!, g.list)}>
                <Text color={COLOR[g.s!]} size="footnote" weight="semibold">{LABEL[g.s!]}</Text>
              </Button>
              <Text dimColor size="footnote">{g.list.length}</Text>
              {g.s === 'done' && !isHide && (
                <Box key="seen-box">
                  <Button key="seen-btn" plain hover={{ underline: true }} onPress={() => markSeen($, g.list)}>
                    <Text color="#4a90d9" size="footnote">既読</Text>
                  </Button>
                </Box>
              )}
            </Box>
            )}
          </Box>
        ))}
      </Box>
    )

    const isBand = await read($, band)
    const isOpts = await read($, showOpts)
    const u = await read($, usage)
    // 上限は 自動の要約の窓（なければモデルの窓）。％も その上限に対して出す
    const lim = u.ctxLimit && u.ctxLimit > 0 ? u.ctxLimit : u.ctxWindow
    const ctxPct = lim > 0 ? Math.min(100, Math.round((u.ctxTokens / lim) * 100)) : u.ctx
    const auto: AutoMark | null = u.ctxAuto && lim > 0 ? { at: Math.min(100, Math.round((u.ctxAuto / lim) * 100)), text: `${Math.round(u.ctxAuto / 1000)}k` } : null
    const ctxText = `${Math.round(u.ctxTokens / 1000)}k / ${Math.round(lim / 1000)}k`
    const now = await $.clock.now()
    const usageBox = (
      <Box flexDirection="column" gap={1}>
        {u.limits.map(r => {
          const w = WIN[r.kind]
          const reset = r.resetsAt ? Date.parse(r.resetsAt) : NaN
          const rest = Number.isFinite(reset) ? reset - now : NaN
          const passed = w && Number.isFinite(rest) ? Math.round(Math.min(100, Math.max(0, (1 - rest / w.span) * 100))) : NaN
          const proj = projection(r.pct, passed)
          const over = proj !== null && proj > 100
          return (
            <Box key={'u-' + r.kind} width="100%" flexDirection="column">
              <Text size="caption">
                <Text weight="semibold">{w?.name ?? r.kind} </Text>
                <Text>{`${r.pct}%`}</Text>
                <Text dimColor>{`${Number.isFinite(rest) ? `・あと ${left(rest)}` : ''}`}</Text>
                {/* 帯に字を書けない画面だけ、経過と見込みを文で出す */}
                {!Svg && Number.isFinite(passed) && <Text dimColor>{`・経過 ${passed}%`}</Text>}
                {!Svg && proj !== null && <Text color={over ? '#e06c75' : '#4ec96b'}>{`・見込み ${proj}%`}</Text>}
              </Text>
              <Box key={'bar-' + r.kind} width="100%">
                {Svg ? (
                  <Svg source={meterSvg(r.pct, passed, proj, svgW)} width={svgW} height={meterH(passed, proj)} alt={`${w?.name ?? r.kind} ${r.pct}%${Number.isFinite(passed) ? `・経過 ${passed}%` : ''}${proj !== null ? `・見込み ${proj}%` : ''}`} />
                ) : (
                  <Progress label={w?.name ?? r.kind} value={Math.min(100, r.pct)} max={100} color="#4a90d9" />
                )}
              </Box>
            </Box>
          )
        })}
        {u.ctxWindow > 0 && (
          <Box key="u-ctx" width="100%">
            {Svg ? (
              <Box flexDirection="column">
                <Text size="caption"><Text weight="semibold">コンテキスト </Text><Text>{`${ctxPct}%`}</Text><Text dimColor>{`・${ctxText}`}</Text></Text>
                <Svg source={meterSvg(ctxPct, NaN, null, svgW, auto)} width={svgW} height={meterH(NaN, null, auto)} alt={`コンテキスト ${ctxPct}%${auto ? `・自動圧縮 ${auto.text}` : ''}`} />
              </Box>
            ) : (
              <Progress label="コンテキスト" value={ctxPct} max={100} valueText={`${ctxPct}%・${ctxText}${auto ? `・自動圧縮 ${auto.text}` : ''}`} color="#4a90d9" />
            )}
          </Box>
        )}
      </Box>
    )
    const optItems: { key: string; pref: PrefKey; on: boolean; label: string }[] = [
      { key: 'usage-btn', pref: 'showUsage', on: isUsage, label: '使用量' },
      { key: 'count-btn', pref: 'showCount', on: isCount, label: '件数' },
      { key: 'pri-btn', pref: 'showPri', on: isPri, label: '優先度' },
      { key: 'pct-btn', pref: 'showPct', on: isPct, label: '進捗率' },
      { key: 'under-btn', pref: 'underBar', on: isUnderOn, label: '下線バー' },
      { key: 'note-btn', pref: 'note', on: showNote, label: 'メモ' },
      { key: 'hide-btn', pref: 'autoHide', on: isHide, label: '完了の自動非表示' },
      { key: 'ses-btn', pref: 'bySession', on: isBySes, label: 'セッション別' },
      { key: 'mine-btn', pref: 'mine', on: isMine, label: 'このセッションのみ' },
      { key: 'band-btn', pref: 'band', on: isBand, label: '入力欄の上' },
    ]
    // デスクトップ：ボタンにマウスを重ねた間だけ、下に縦のメニューを出す。低い置き場では 2 列にする
    // ほかの画面（重ねる操作の無いモバイルなど）：押すと、見出しの下にボタンを並べる
    const isMenu = e.surface === 'desktop'
    const is2col = bodyRows > 0 && bodyRows < 16
    const optBtn = isMenu ? (
      <Box key="opt-box">
        <Button key="opt-btn" variant="secondary" onPress={() => {}}><Text dimColor>表示設定 ▾</Text></Button>
        <Box position="absolute" top={1.2} right={0} width={is2col ? 42 : 21} flexDirection={is2col ? 'row' : 'column'} flexWrap={is2col ? 'wrap' : undefined} paddingX={1} paddingY={0.3} backgroundColor={TIP_BG} display="none" hover={{ display: 'flex' }}>
          {optItems.map(o => (
            <Box key={'mi-' + o.key} width={is2col ? 20 : undefined} flexShrink={0}>
              <Button key={o.key} plain hover={{ underline: true }} onPress={() => togglePref($, o.pref)}>
                <Text color={o.on ? ON_COLOR : '#a0a4ac'} weight={o.on ? 'semibold' : undefined}>{`${o.on ? '■' : '□'} ${o.label}`}</Text>
              </Button>
            </Box>
          ))}
        </Box>
      </Box>
    ) : (
      <Button key="opt-btn" variant="secondary" onPress={() => togglePref($, 'showOpts')}><Text dimColor={!isOpts}>{isOpts ? '表示設定 ▴' : '表示設定 ▾'}</Text></Button>
    )
    const optsRow = !isMenu && isOpts && (
      <Box key="opts" flexDirection="row" gap={1} flexWrap="wrap" justifyContent="flex-start">
        {optItems.map(o => (
          <Button key={o.key} variant="secondary" onPress={() => togglePref($, o.pref)}><Text color={o.on ? ON_COLOR : undefined} dimColor={!o.on} weight={o.on ? 'semibold' : undefined}>{o.label}</Text></Button>
        ))}
      </Box>
    )
    const compactBtn = (
      <Button key="compact-btn" variant="secondary" onPress={() => compactNow($)}><Text dimColor>Compact</Text></Button>
    )
    // 見出しの行：使用量とタスクで同じ形（左に見出し、右端にボタン）
    const head = (key: string, title: string, btn: typeof optBtn, mid?: typeof pills | false) => (
      <Box key={key} flexDirection="row" gap={2} alignItems="center" flexWrap="wrap">
        <Text weight="semibold" size="body">{title}</Text>
        {mid}
        <Box key={key + '-sp'} flexGrow={1} />
        {btn}
      </Box>
    )
    const foot = <Text dimColor size="caption">{isHide ? `完了は ${b.doneHideMinutes} 分後に非表示` : '完了は既読まで表示'}</Text>
    const errLine = b.error && <Text color={COLOR.hold} size="footnote">{b.error}</Text>
    if (lay.wide) {
      // 横長：左に見出し・件数・ボタンを 1 行にまとめ、その下に一覧を何列かで並べる。右に使用量
      return (
        <Box flexDirection="row" gap={COL_GAP}>
          {/* 後に書いた物ほど手前に描かれる。メニューが一覧の手前に出るよう、下から順に書いて逆向きに並べる */}
          <Box key="w-tasks" flexDirection="column-reverse" justifyContent="flex-end" gap={1} flexGrow={1} flexShrink={1}>
            {foot}
            {list}
            {errLine}
            {optsRow}
            {head('h-tasks', 'タスク', optBtn, isCount && pills)}
          </Box>
          {isUsage && (
            <Box key="w-usage" flexDirection="column" gap={1} width={lay.usageCols} flexShrink={0}>
              {head('h-usage', '使用量', compactBtn)}
              {usageBox}
            </Box>
          )}
        </Box>
      )
    }
    return (
      // 横長と同じく、メニューが一覧の手前に出るよう、下から順に書いて逆向きに並べる
      <Box flexDirection="column-reverse" justifyContent="flex-end" gap={1}>
        {foot}
        {list}
        {errLine}
        {isCount && pills}
        {optsRow}
        {head('h-tasks', 'タスク', optBtn)}
        {isUsage && usageBox}
        {isUsage && head('h-usage', '使用量', compactBtn)}
      </Box>
    )
  })
  // 入力欄の上の 1 行：件数を押すと、その状態の作業が下に並ぶ。作業を押すと入力欄に入る
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || !(await read($, band))) return next(e)
    const b = await read($, board)
    const shown = visible(b, await $.clock.now(), await read($, autoHide), await read($, seen), await read($, mine))
    if (shown.length === 0) return next(e)
    const isOpen = await read($, bandOpen)
    const nowB = await $.clock.now()
    const cnt = (st: TaskStatus) => shown.filter(t => t.status === st).length
    const { Box, Text, Button } = $.ui.resolve(e)
    const groups = (['doing', 'check', 'hold', 'todo', 'done'] as TaskStatus[])
      .map(s => ({ s, list: shown.filter(t => t.status === s) }))
      .filter(g => g.list.length > 0)
    return (
      <Box flexDirection="column" rowGap="xs">
        <Box flexDirection="row" gap={2} alignItems="center">
          <Box key="band-head">
            <Button key="band-toggle" plain hover={{ underline: true }} onPress={() => update($, bandOpen, v => !v)}>
              <Text weight="semibold" size="footnote">{isOpen ? 'タスク ▾' : 'タスク ▸'}</Text>
            </Button>
          </Box>
          {(['doing', 'check', 'hold', 'todo'] as TaskStatus[]).map(st => (
            <Text key={'c-' + st} size="footnote">
              <Text color={COLOR[st]} weight="bold">{String(cnt(st))}</Text>
              <Text dimColor> {LABEL[st]}</Text>
            </Text>
          ))}
          <Text key="c-rest" size="footnote">
            <Text color="#4a90d9" weight="bold">{String(cnt('doing') + cnt('check') + cnt('hold') + cnt('todo'))}</Text>
            <Text dimColor> 残り</Text>
          </Text>
        </Box>
        {isOpen &&
          groups.map(g => (
            // 状態の区切り：線の代わりに、左の見出しを状態の色で塗る（作業が折り返しても、まとまりの高さいっぱいに続く）
            <Box key={'g-' + g.s} flexDirection="row" gap={1} alignItems="stretch">
              <Box key={'gh-' + g.s} width={9} flexShrink={0} justifyContent="center" alignItems="center" backgroundColor={COLOR[g.s]}>
                <Button key={'ball-' + g.s} plain hover={{ underline: true }} onPress={() => quoteAll($, g.s, g.list)}>
                  <Text size="footnote" color="#1a1a1a" weight="semibold">{LABEL[g.s]}</Text>
                </Button>
              </Box>
              <Box key={'gl-' + g.s} flexDirection="row" flexWrap="wrap" flexGrow={1} flexShrink={1} columnGap={1}>
              {g.list.map(t => (
                <Box key={t.id} width={32} flexShrink={0}>
                  <Button key={'bq-' + t.id} plain hover={{ underline: true }} onPress={() => quote($, t)}>
                    <Text size="footnote">
                      <Text color={COLOR[g.s]}>▎</Text>
                      <Text dimColor={g.s === 'done' || (!isLive(t, b, nowB) && isStale(t, b, nowB))} color={isLive(t, b, nowB) ? COLOR.doing : undefined} weight={isLive(t, b, nowB) ? 'semibold' : undefined}>{t.title}</Text>
                    </Text>
                  </Button>
                </Box>
              ))}
              </Box>
            </Box>
          ))}
      </Box>
    )
  })
}
