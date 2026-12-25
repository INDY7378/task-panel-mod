// ── 一覧の行を自動で動かす（AI が書き忘れても動く） ──
// ここは中身だけ（ファイルや $ にさわらない）。検査で確かめやすいように、純な関数だけを置く。

export type Row = Record<string, unknown>

/** 行 id の印：[task:abc] の形。文の中の物を全部拾う */
export function taskIdsIn(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/\[task:([\w.\-]+)\]/g)) if (m[1] && !out.includes(m[1])) out.push(m[1])
  return out
}

const bare = (id: string) => id.replace(/^local_/, '')
const listOf = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
export const workersOf = (r: Row) => listOf(r.worker).map(bare)
const open = (r: Row) => r.status !== 'done'

/**
 * このセッションが「今」受け持つ行を決める。
 * 1. 印（[task:id]）で名指しされた行（終わっていない物）
 * 2. 前のターンから覚えている行
 * 3. worker に自分がいる、終わっていない・保留でない行が 1 つだけならそれ（2 つ以上なら対応中の 1 つ）
 */
export function pickCurrent(rows: Row[], me: string, hints: string[], held?: string): string | undefined {
  const byId = new Map(rows.map(r => [String(r.id), r]))
  for (const h of hints) { const r = byId.get(h); if (r && open(r)) return h }
  if (held) { const r = byId.get(held); if (r && open(r) && r.status !== 'hold') return held }
  const mine = rows.filter(r => open(r) && r.status !== 'hold' && workersOf(r).includes(bare(me)))
  if (mine.length === 1) return String(mine[0]!.id)
  const doing = mine.filter(r => r.status === 'doing')
  return doing.length === 1 ? String(doing[0]!.id) : undefined
}

/** ターンの始まり：未着手なら対応中へ（確認待ち・保留は人が決めた物なのでさわらない）。worker に自分を足す */
export function startRow(r: Row, me: string, iso: string): Row {
  const ws = listOf(r.worker)
  const out: Row = { ...r }
  if (!ws.map(bare).includes(bare(me))) out.worker = [...ws, me]
  if (r.status === 'todo') { out.status = 'doing'; out.at = iso }
  return out
}

/** git commit の出力から、コミット番号と 1 行目の要約を拾う（例「[main 1a2b3c4] 直し」） */
export function parseCommit(stdout: string): { hash: string; subject: string } | undefined {
  const m = stdout.match(/^\[[^\]\n]*?\b([0-9a-f]{7,40})\]\s*(.*)$/m)
  return m ? { hash: m[1]!, subject: (m[2] ?? '').trim() } : undefined
}
export const isCommitCmd = (cmd: string) => /(^|[;&|\s(])git(\s+-C\s+\S+|\s+-c\s+\S+)*\s+commit\b/.test(cmd)

/** コミットを行に入れる：note を「コミット 番号：要約」に、at を今に */
export function commitRow(r: Row, c: { hash: string; subject: string }, iso: string): Row {
  const subj = c.subject.replace(/\[task:[^\]]*\]\s*/g, '').trim()
  const note = `コミット ${c.hash.slice(0, 7)}：${subj}`
  return { ...r, note: [...note].length > 40 ? [...note].slice(0, 39).join('') + '…' : note, at: iso }
}

/** 行の id（id の無い行は題を使う。パネルの読み方と同じ） */
export const rowId = (r: Row) => (typeof r.id === 'string' ? r.id : String(r.title ?? ''))

/** 利用者がパネルで「確認済み」を押した行：確認待ちだけを完了にし、戻すための元の進捗率を confirmed に残す */
export function confirmRow(r: Row, iso: string): Row | undefined {
  if (r.status !== 'check') return undefined
  return { ...r, status: 'done', pct: 100, doneAt: iso, at: iso, confirmed: { by: 'user', at: iso, ...(r.pct !== undefined ? { pct: r.pct } : {}) } }
}

/** 「戻す」：確認済みで完了にした行だけを、元の進捗率の確認待ちに戻す */
export function unconfirmRow(r: Row, iso: string): Row | undefined {
  if (r.status !== 'done' || !r.confirmed || typeof r.confirmed !== 'object') return undefined
  const { confirmed, doneAt: _doneAt, pct: _pct, ...rest } = r
  const old = (confirmed as Row).pct
  return { ...rest, status: 'check', at: iso, ...(old !== undefined ? { pct: old } : {}) }
}

/**
 * 一覧の JSON の文に、行ごとの直しをかける。変えるのは fn が返した行だけ。
 * 変わらなければ undefined（書かない）。形（配列 / {tasks}）とほかの欄はそのまま残す
 */
export function patchText(text: string, fn: (r: Row) => Row | undefined, iso?: string): string | undefined {
  const raw = JSON.parse(text) as unknown
  const arr: Row[] | undefined = Array.isArray(raw) ? raw : Array.isArray((raw as Row)?.tasks) ? ((raw as Row).tasks as Row[]) : undefined
  if (!arr) return undefined
  let changed = false
  const next = arr.map(r => {
    const n = r && typeof r === 'object' ? fn(r) : undefined
    if (n && n !== r && JSON.stringify(n) !== JSON.stringify(r)) { changed = true; return n }
    return r
  })
  if (!changed) return undefined
  const out = Array.isArray(raw) ? next : { ...(raw as Row), tasks: next, ...(iso ? { updatedAt: iso } : {}) }
  return JSON.stringify(out, null, 2)
}

/**
 * ターンを終えようとした係を、止めずに続けさせるか（2026-12-13 shnostop）。
 * 続けさせる：最後の文に「次に・残り・続けて・取りかかります」などがあり、質問・答え待ち・全部済みの言葉が無い時。
 */
const ASKING = /[?？]\s*$|[?？]\s*\n|答え待ち|確認待ち|返事待ち|ご確認|確かめてもらえ|決めてもらえ|選んでください|教えてください|どちらに|よいですか|いいですか|しますか|お願いします/
const DONE = /全部(済|終|完了)|すべて(済|終|完了)|以上です|完了しました|終わりました|残りはありません|残りなし/
const MORE = /次に|次は|残り|続けて|続きを|取りかかります|取り掛かります|進めます|これから|このあと|この後|引き続き/
export function shouldContinue(last: string): boolean {
  const tail = last.trim().slice(-600)
  if (tail === '' || ASKING.test(tail) || DONE.test(tail)) return false
  return MORE.test(tail)
}

/**
 * 印（[task:id]）が無い時に、文（頼み・コミットの要約）から行を当てる（2026-12-13 利用者「動いてないじゃん」）。
 * 行の題・note の 3 文字の切れ端が文に何個あるかで点を付け、いちばん高い 1 行だけを返す（同点・2 個未満なら決めない）。
 * 終わった行・保留の行は選ばない。
 */
export function guessRow(rows: Row[], text: string): string | undefined {
  const t = text.replace(/\s+/g, '')
  if (t.length < 3) return undefined
  let best: string | undefined
  let top = 0
  let tie = false
  for (const r of rows) {
    if (!open(r) || r.status === 'hold') continue
    const src = [...String(r.title ?? '').replace(/\s+/g, '')]
    const seen = new Set<string>()
    for (let i = 0; i + 3 <= src.length; i++) seen.add(src.slice(i, i + 3).join(''))
    let n = 0
    for (const g of seen) if (t.includes(g)) n++
    if (n > top) { top = n; best = String(r.id); tie = false } else if (n === top && n > 0) tie = true
  }
  return top >= 2 && !tie ? best : undefined
}

// ── 一覧の書き忘れの点検（2026-12-18 利用者「タスク管理の監視は常時」） ──
const ownerIds = (r: Row) => listOf(r.session).map(bare)
const rowTime = (r: Row) => Math.max(...[r.at, r.updatedAt, r.doneAt].map(v => (typeof v === 'string' ? Date.parse(v) : NaN)).filter(Number.isFinite), -Infinity)
/** 係への依頼の道具か（始める・送る・サブエージェント） */
export const isDelegateTool = (tool: string) => /(^|__)start_session$/.test(tool) || tool === 'SendMessage' || tool === 'Agent'
/** 依頼の相手の名前・id（SendMessage の to、start_session の name・proposal_id） */
export function delegateTargets(e: Record<string, unknown>): string[] {
  return ['to', 'name', 'proposal_id'].map(k => e[k]).filter((x): x is string => typeof x === 'string' && x !== '').map(bare)
}
/**
 * 依頼のあと、一覧に その係の行が見当たらないか。
 * 見当たる＝自分の行（session が自分）で、worker に相手がいる行か、この数分（recentMs）に書きかえた行がある
 */
export function missingDelegateRow(rows: Row[], me: string, targets: string[], now: number, recentMs = 5 * 60_000): boolean {
  const mine = rows.filter(r => ownerIds(r).includes(bare(me)))
  if (mine.some(r => targets.length > 0 && workersOf(r).some(w => targets.includes(w)))) return false
  return !mine.some(r => now - rowTime(r) <= recentMs)
}
/** ペイントの答え・ほかのセッションの報告の通知を受けた番か */
export const isReportTurn = (text: string) => /<side-sessions-event|<task-notification|marks\.json|_shots[\\/]_kei/.test(text)
/** 自分の行（session か worker が自分）の中身の印：ターンの前後で比べる */
export function mySig(rows: Row[], me: string): string {
  const m = bare(me)
  return JSON.stringify(rows.filter(r => ownerIds(r).includes(m) || workersOf(r).includes(m)).map(r => [r.id, r.status, r.pct, r.note, r.at, r.updatedAt, r.worker]))
}
