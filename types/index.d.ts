export type Priority = 'high' | 'mid' | 'low'
export type TaskStatus = 'doing' | 'check' | 'todo' | 'hold' | 'done'
export type Task = { id: string; title: string; status: TaskStatus; note?: string; priority?: Priority; pct?: number; active?: boolean; doneAt?: string; sessions?: string[]; workers?: string[]; at?: string; confirmed?: boolean; open?: string; owner?: string }
export type Board = { doneHideMinutes: number; updatedAt?: string; tasks: Task[]; error?: string; act?: Record<string, number>; names?: Record<string, string>; rowAt?: Record<string, number>; bg?: Record<string, number>; cur?: Record<string, string> }

export type Usage = { limits: { kind: string; pct: number; resetsAt?: string }[]; ctx: number; ctxTokens: number; ctxWindow: number; ctxLimit?: number; ctxAuto?: number }

declare module 'claude-code' {
  interface PluginState {
    'task-panel-mod': { board: Shaped<Board>; open: Shaped<boolean>; band: Shaped<boolean>; bandPick: Shaped<TaskStatus | ''>; usage: Shaped<Usage>; bandOpen: Shaped<boolean>; showPri: Shaped<boolean>; showPct: Shaped<boolean>; showCount: Shaped<boolean>; showUsage: Shaped<boolean>; underBar: Shaped<boolean>; autoHide: Shaped<boolean>; seen: Shaped<string[]>; mine: Shaped<boolean>; bySession: Shaped<boolean>; showOpts: Shaped<boolean>; folded: Shaped<string[]> }
  }
}
