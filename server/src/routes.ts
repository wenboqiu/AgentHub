import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type pg from 'pg'
import { isWebPath } from './web.ts'
import {
  AGENTS,
  MESSAGE_ROLES,
  STATES,
  abortPendingSession,
  ackAll,
  ackSession,
  activeRun,
  activeTaskRun,
  appendEventMessages,
  applyEvent,
  cleanText,
  closeTaskRuns,
  createApproval,
  createPendingSession,
  createRun,
  lastRunModel,
  createTaskRun,
  annotateApproval,
  decideApproval,
  expireApproval,
  expireApprovalsOfRuns,
  expireHookApprovalsOfMachine,
  expirePending,
  failActiveRuns,
  getApproval,
  getRun,
  getSession,
  getMessage,
  getMessageImage,
  rateMessage,
  nativeKey,
  type MessageMeta,
  replaceHistory,
  insertMessage,
  isPendingId,
  latestRun,
  listActivity,
  listExecutions,
  listMessages,
  listSessions,
  pendingApprovals,
  removeSession,
  reopenApproval,
  renamePendingSession,
  setRunStatus,
  setRunUsage,
  setRunModelIfEmpty,
  stopTaskRun,
  type Approval,
  type EventIn,
  type Message,
  type Run,
  type RunUsage,
  type Session,
} from './db.ts'
import { authenticate, type Kick } from './auth.ts'
import { ackReminder, collectReminders, listReminders } from './reminders.ts'
import { evaluateNotify, getSettings, saveSettings } from './notify.ts'
import { getPrefs, savePrefs } from './prefs.ts'
import { buildFailureDigest, buildReviewDigest, getDigests } from './digest.ts'
import { AbortSpreeTracker, cleanupWatchdog, claimStalled, stalledSessions } from './watchdog.ts'
import { taskThread } from './threads.ts'
import { addReviewItem, decideReviewItem, getReview, DECISION_RULE } from './review.ts'
import { bumpAttempts, dequeueDispatch, enqueueDispatch, expireQueued, queuedFor } from './queue.ts'
import { dispatchBoard } from './board.ts'
import { AUTO_ALLOW_PER_TASK_HOUR, acceptTask, createDelivery, decisionStats, getDelivery, getMandate, getMandateMode, judgeByMandate, recentAutoAllowCount, recordDecision, setMandateMode, signMandate, tagApproval, type Mandate, type MandateMode } from './mandate.ts'
import { applyRole, deleteRole, findRole, getRole, listManagers, listRoles, pickManagerFor, roleModel, saveRole } from './roles.ts'
import { pickDispatchModel } from './model-pick.ts'
import { appendBrief, deleteProject, deleteBrief, findProject, getProject, listBrief, listMachines, listProjects, pickProjectDir, recentBrief, renameMachine, saveProject } from './projects.ts'
import { artifactPath, buildArtifact, deleteArtifact, getArtifact, saveArtifact, summarize } from './artifacts.ts'
import { addMemory, composeInstructions, deleteMemory, listMemories, markMemoriesUsed, pickMemories, updateMemory } from './memories.ts'
import {
  ASSISTANT_TITLE,
  draftPatch,
  followupMessage,
  getDraft,
  getThread,
  isAssistantSession,
  listDrafts,
  markDispatch,
  markDraft,
  openingMessage,
  recordReply,
  resetThread,
  startThread,
} from './assistant.ts'
import {
  NO_FORK,
  PROPOSAL_TITLE,
  createTicket,
  forkInfo,
  generateProposal,
  getProposal,
  listProposals,
  markProposal,
  markRefineRun,
  missingSessionError,
  planDelivery,
  promoteToDraft,
  proposalPatch,
  recordRefine,
  restoreProposal,
  refineMessage,
  sessionKeyOf,
  ticketMessage,
  toChecklist,
  type Delivery,
  type Proposal,
} from './proposals.ts'
import { composeTicket, getManager, logAuto, quota, recentApproveCount, recentAutoCount, runDispatchTick, runningCount, saveManager } from './dispatch-manager.ts'
import { boundaryLine, hasConstraints, judgeApproval } from './referee.ts'
import { StatsParamError, queryStats, resolveStatsTz, rollupStats } from './stats.ts'
import { TaskError, deleteGoal, deleteTask, getTask, id as entityId, linkSession, listGoals, listTasks, object, saveGoal, saveTask, syncTaskForSession, tasksForSession, text as taskText, type Task } from './tasks.ts'
import { ATTACHMENT_BODY_LIMIT, addAttachment, assertRefs, attachmentData, deleteAttachment, listAttachments, prepareAttachment, readableNotes, stripRef } from './attachments.ts'

type Sock = {
  send(data: string): void
  ping(): void
  close(code?: number, reason?: string): void
  on(ev: string, fn: (...args: any[]) => void): void
  readyState: number
}

export type RouteOptions = {
  // 统计页：同一用户两次触发汇总刷新的最短间隔（毫秒），默认 60 秒
  statsRefreshMs?: number
  // 等执行器返回历史记录的最长时间（毫秒），测试里调短
  historyTimeoutMs?: number
  reminderIntervalMs?: number
  // Watchdog：检查间隔、running 多久没新事件算卡死、失败连击阈值与窗口
  watchdogIntervalMs?: number
  stallAfterMs?: number
  abortSpreeCount?: number
  abortSpreeWindowMs?: number
  // 派活排队：排队项存活时间、一次上线最多投递几条、失败多少次后放弃、过期清扫间隔
  queueTtlMs?: number
  queueDrainLimit?: number
  queueMaxAttempts?: number
  queueSweepIntervalMs?: number
  /** 项目经理自动派发的巡检间隔（默认 60 秒） */
  dispatchIntervalMs?: number
  /** 完成/中断的会话挂多久没人确认就自动转入已处理（默认 2 小时） */
  pendingExpireMs?: number
}

type HistoryResult = { messages: ({ role: string; text: string; at?: string; images?: string[] } & MessageMeta)[]; error?: string }

/** 历史同步里的图片：只收 data URL，限单张和总量，防止一次同步拖着几十 MB 走 WS */
const HISTORY_IMAGE_MAX_CHARS = 8_000_000
const HISTORY_IMAGE_MAX_TOTAL = 48_000_000
export function historyImages(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  let total = 0
  const out: string[] = []
  for (const u of raw) {
    if (typeof u !== 'string' || !u.startsWith('data:image/') || u.length > HISTORY_IMAGE_MAX_CHARS) continue
    total += u.length
    if (total > HISTORY_IMAGE_MAX_TOTAL) break
    out.push(u)
  }
  return out.length ? out : undefined
}

function bearer(req: FastifyRequest) {
  const h = req.headers.authorization ?? ''
  return h.startsWith('Bearer ') ? h.slice(7) : ''
}

// 一个 WS 连接：属于哪个账号、哪个设备会话（踢设备时按它们关闭）
type Conn = { sock: Sock; userId: number; authSessionId: number }
type Exec = Conn & { machine: string; replyBranch: boolean; roleV1: boolean; mandateV1: boolean; agents: string[] }
const INVALID_LOGIN = 4401

// Codex Desktop 结束一轮时不一定会写终态（直接关窗口、进程被杀都只留下 task_started），
// 会话就会永远停在 running，把手机端的发送按钮锁死。
// 超过这个时长没有任何新事件，就不再拿 running 拦发送（强行续跑最多让 Codex 报一次错，
// 但比用户永远发不出去要好）。客户端 sendBlockReason 用同一个阈值。
export const STALE_RUNNING_MS = 30 * 60_000
const stuckRunning = (s: { state: string; eventAt: string }) =>
  s.state === 'running' && Date.now() - Date.parse(s.eventAt) > STALE_RUNNING_MS

function parseEvent(raw: unknown): EventIn | null {
  if (!raw || typeof raw !== 'object') return null
  const e = raw as Record<string, unknown>
  if (!AGENTS.includes(e.agent as never) || !STATES.includes(e.state as never)) return null
  if (typeof e.sessionId !== 'string' || !e.sessionId || typeof e.at !== 'string' || Number.isNaN(Date.parse(e.at))) return null
  if (e.expectedAt !== undefined && (typeof e.expectedAt !== 'string' || Number.isNaN(Date.parse(e.expectedAt)))) return null
  if (e.readAt !== undefined && (typeof e.readAt !== 'string' || Number.isNaN(Date.parse(e.readAt)))) return null
  // Postgres 的 text 不能含 NUL，不去掉会整批 500
  const clean = (v: string) => v.replaceAll('\0', '')
  const str = (v: unknown) => (typeof v === 'string' ? clean(v) : '')
  // 活动桶（可选）：时间戳必须可解析，count 限制在合理范围
  let buckets: { at: string; count: number }[] | undefined
  if (e.buckets !== undefined) {
    if (!Array.isArray(e.buckets) || e.buckets.length > 2000) return null
    buckets = []
    for (const b of e.buckets) {
      if (!b || typeof b !== 'object') return null
      const o = b as Record<string, unknown>
      if (typeof o.at !== 'string' || Number.isNaN(Date.parse(o.at))) return null
      buckets.push({ at: o.at, count: typeof o.count === 'number' && Number.isInteger(o.count) && o.count > 0 && o.count <= 1000 ? o.count : 1 })
    }
  }
  // 随事件上来的正文（可选，只读监听类用）：坏的条目丢掉，别让整条事件作废——
  // 状态比正文重要，正文丢了下一轮还能补
  let messages: { role: 'user' | 'assistant'; text: string; at?: string }[] | undefined
  if (e.messages !== undefined) {
    if (!Array.isArray(e.messages) || e.messages.length > 60) return null
    const kept: { role: 'user' | 'assistant'; text: string; at?: string }[] = []
    for (const m of e.messages) {
      if (!m || typeof m !== 'object') continue
      const o = m as Record<string, unknown>
      if (o.role !== 'user' && o.role !== 'assistant') continue
      if (typeof o.text !== 'string') continue
      const text = clean(o.text)
      if (!text.trim()) continue
      kept.push({
        role: o.role,
        text,
        at: typeof o.at === 'string' && !Number.isNaN(Date.parse(o.at)) ? o.at : undefined,
      })
    }
    messages = kept.length ? kept : undefined
  }
  return {
    agent: e.agent as EventIn['agent'],
    sessionId: clean(e.sessionId),
    machine: str(e.machine) || 'unknown',
    cwd: str(e.cwd),
    state: e.state as EventIn['state'],
    at: e.at,
    title: typeof e.title === 'string' ? clean(e.title).slice(0, 200) : undefined,
    summary: typeof e.summary === 'string' ? clean(e.summary) : undefined,
    pid: typeof e.pid === 'number' && Number.isInteger(e.pid) && e.pid > 0 ? e.pid : null,
    quiet: e.quiet === true,
    bgTasks: typeof e.bgTasks === 'number' && Number.isFinite(e.bgTasks) && e.bgTasks > 0 ? Math.trunc(e.bgTasks) : 0,
    expectedAt: e.expectedAt as string | undefined,
    readAt: e.readAt as string | undefined,
    buckets,
    messages,
  }
}

const TERMINAL = ['done', 'failed', 'stopped']
const PENDING = ':pending-'
const SESSION_KEY_RE = /^[A-Za-z0-9_-]{1,100}$/

const execKey = (userId: number, machine: string) => `${userId}:${machine}`

/** 能远程派活的工具；派活校验只认这几个。
 *  豆包只做监听；WorkBuddy 也只做监听——桌面端内置的 lite bundle 没有独立登录态（实测派活必报
 *  `Authentication required`），而能自己 `/login` 的那份就是 npm 完整版，也就是 codebuddy。 */
const DISPATCH_AGENTS = ['claude', 'codex', 'zcode', 'codebuddy'] as const
type DispatchAgent = (typeof DISPATCH_AGENTS)[number]
/** 执行器探测后会一并上报的工具 = 可派活的四种 + 只监听的 workbuddy（豆包不探测、不上报）。
 *  caps 里保留它，设备页才显示得出「装了 WorkBuddy（只监听）」，而不是把整台机器判成「未上报工具」；
 *  派活校验仍只认 DISPATCH_AGENTS。 */
const REPORTED_AGENTS: readonly string[] = [...DISPATCH_AGENTS, 'workbuddy']
const isReportedAgent = (a: unknown): a is string =>
  typeof a === 'string' && REPORTED_AGENTS.includes(a)
/** 派活校验同时也是类型收窄：后面拿 agent 当强类型用 */
const isDispatchAgent = (a: unknown): a is DispatchAgent =>
  typeof a === 'string' && (DISPATCH_AGENTS as readonly string[]).includes(a)
/** 解析执行器上报的 agents 参数（逗号分隔）：只留认识的、去重，空 = 不知道 */
function parseAgents(raw: string | null): string[] {
  const list = (raw ?? '').split(',').map(s => s.trim().toLowerCase()).filter(s => isReportedAgent(s))
  return [...new Set(list)]
}

/** Codex 提问的 questions JSON：解析出问题文本；解析失败退回原文片段 */
function userInputQuestions(detail: string): { id: string; question: string; options: { label: string; description?: string }[] }[] | null {
  try {
    const v = JSON.parse(detail)
    if (!Array.isArray(v) || !v.length) return null
    const out = v
      .filter((q): q is Record<string, unknown> => !!q && typeof q === 'object' && typeof (q as {id?:unknown}).id === 'string')
      .map(q => ({
        id: String(q.id),
        question: typeof q.question === 'string' ? q.question : String(q.header ?? ''),
        options: Array.isArray(q.options)
          ? q.options.filter((o): o is { label: string; description?: string } => !!o && typeof o === 'object' && typeof (o as {label?:unknown}).label === 'string')
          : [],
      }))
    return out.length ? out : null
  } catch {
    return null
  }
}

/** 用户附图的限制：单张小、张数少，因为要经 WS 转给执行端 */
const USER_IMAGE_PREFIXES = ['data:image/png;base64,', 'data:image/jpeg;base64,', 'data:image/webp;base64,', 'data:image/gif;base64,']
const USER_IMAGE_MAX_CHARS = 2_500_000
const USER_IMAGE_MAX_COUNT = 4
/** 这条路由要收图，body 上限比全局的 1MB 大 */
export const MESSAGE_BODY_LIMIT = 12 * 1024 * 1024

/** 清洗用户附图；返回字符串数组，或 { error } 说明为什么不行 */
function cleanUserImages(raw: unknown): string[] | { error: string } {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) return { error: 'images 必须是数组' }
  if (raw.length > USER_IMAGE_MAX_COUNT) return { error: `最多附带 ${USER_IMAGE_MAX_COUNT} 张图片` }
  const out: string[] = []
  for (const u of raw) {
    if (typeof u !== 'string' || !USER_IMAGE_PREFIXES.some(p => u.startsWith(p))) return { error: '图片格式不支持，只接受 png / jpeg / webp / gif' }
    if (u.length > USER_IMAGE_MAX_CHARS) return { error: '单张图片太大了，请压缩后再发' }
    out.push(u)
  }
  return out
}

/**
 * 清洗执行器上报的 token 用量：只认已知数值字段，防止执行端塞进来一坨任意 JSON。
 * 连一个数都没有就当没报过（返回 null）。
 */
function cleanUsage(raw: unknown): RunUsage | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const num = (k: string) => {
    const v = o[k]
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0
  }
  const input = num('input'), output = num('output')
  const cached = num('cached'), reasoning = num('reasoning')
  const total = num('total') || input + output + cached
  const cost = typeof o.costUsd === 'number' && Number.isFinite(o.costUsd) && o.costUsd > 0 ? Math.min(o.costUsd, 1000) : 0
  // 积分制计费（ZCode 系）可能只有积分没有 token 数，也算有效用量
  const credits = typeof o.credits === 'number' && Number.isFinite(o.credits) && o.credits > 0 ? o.credits : 0
  if (!input && !output && !cached && !credits) return null
  return { input, output, total, ...(cached ? { cached } : {}), ...(reasoning ? { reasoning } : {}), ...(cost ? { costUsd: cost } : {}), ...(credits ? { credits } : {}) }
}

/** 执行器上报的「正在做什么」：kind 为 idle 表示这轮没有在说的话，界面回到中性提示 */
export type LiveActivity = { runId: string; sessionId: string; kind: 'thinking' | 'tool' | 'text' | 'idle'; text: string; at: string }

/** 审批/提问入库消息的标题 */
function approvalHeading(tool: string, detail: string): string {
  if (tool !== 'userInput') return `请求授权：${tool} ${detail}`
  const qs = userInputQuestions(detail)
  if (!qs) return `Codex 提问：${detail.slice(0, 200)}`
  const head = qs.map(q => q.question).join(' / ')
  return `Codex 提问：${head.slice(0, 300)}`
}

// 返回 kick：删除设备会话 / 账号后，用它立刻关闭对应的 WS（viewer 和执行器）
export function registerRoutes(app: FastifyInstance, pool: pg.Pool, opts: RouteOptions = {}): Kick {
  // 图片进历史后一次同步可能带几十 MB，10 秒在慢网络上不够
  const historyTimeoutMs = opts.historyTimeoutMs ?? 30_000
  const stallAfterMs = opts.stallAfterMs ?? 45 * 60_000
  // 排队项 24 小时后作废；一次上线最多投递 3 条，失败 3 次放弃
  const queueTtlMs = opts.queueTtlMs ?? 24 * 3600_000
  const queueDrainLimit = opts.queueDrainLimit ?? 3
  const queueMaxAttempts = opts.queueMaxAttempts ?? 3
  // 统计：用户 -> 上次刷新汇总的时间（内存态）
  const statsRefreshMs = opts.statsRefreshMs ?? 60_000
  const statsRefreshed = new Map<number, number>()
  // 反复失败计数（内存态，服务重启清零）
  const spree = new AbortSpreeTracker(opts.abortSpreeCount ?? 3, opts.abortSpreeWindowMs ?? 2 * 3600_000)
  const clients = new Set<Conn>()
  // (userId, machine) -> 在线执行器连接
  const executors = new Map<string, Exec>()
  // (userId, machine) -> 开着 AgentHub、但没开「远程执行」的电脑（exec=off 连上来，不接活）。
  // 单独一张表：executors 里永远只有能接活的，派活 / 续聊 / 读历史那些「在不在线」的判断都不用改
  const listeners = new Map<string, Conn & { machine: string }>()
  const listeningList = (userId: number) =>
    [...listeners.values()].filter(e => e.userId === userId).map(e => e.machine).sort()
  // (userId, machine) -> 这台电脑上报过能跑哪些工具（claude / codex / zcode）。
  // 执行器断线也留着：给离线电脑派活是常事，靠它判断「这台装没装这个工具」。
  // 只放内存——重启后等电脑再连一次就补上；空数组 = 从没上报过（老客户端），按「不知道」处理。
  const capsByMachine = new Map<string, string[]>()
  /** 某个账号下每台电脑的工具清单；只返回上报过的，没上报的不出现在表里 */
  const capsOfUser = (userId: number) => {
    const out = new Map<string, string[]>()
    for (const [key, agents] of capsByMachine) {
      const [uid, ...rest] = key.split(':')
      if (Number(uid) !== userId) continue
      out.set(rest.join(':'), agents)
    }
    return out
  }
  // 等待执行器返回的历史请求
  const historyWaits = new Map<string, { userId: number; machine: string; resolve: (r: HistoryResult) => void }>()
  // 等待执行器返回的文件预览请求
  type FileResult = { path?: string; text?: string; size?: number; truncated?: boolean; error?: string }
  const fileWaits = new Map<string, { userId: number; machine: string; resolve: (r: FileResult) => void }>()
  // 每个 run 最近一次「正在做什么」：执行器实时上报，只放内存（不需要持久化），
  // 中途打开会话时随 /messages 一起下发，界面才不会一进来就空着
  const liveActivity = new Map<string, LiveActivity>()

  // 所有推送都只发给同一账号的 viewer
  const broadcast = (userId: number, msg: unknown) => {
    const text = JSON.stringify(msg)
    for (const c of clients) if (c.userId === userId && c.sock.readyState === 1) c.sock.send(text)
  }
  const pushSession = (userId: number, session: Session, notify: boolean) => broadcast(userId, { type: 'session', session, notify })
  const agentList = (userId: number) =>
    [...executors.values()]
      .filter(e => e.userId === userId)
      .map(e => e.machine)
      .sort()
  const pushAgents = (userId: number) => broadcast(userId, { type: 'agents', agents: agentList(userId) })
  const sendExecutor = (userId: number, machine: string, msg: unknown) => {
    const e = executors.get(execKey(userId, machine))
    if (!e || e.sock.readyState !== 1) return false
    try { e.sock.send(JSON.stringify(msg)); return true } catch { return false }
  }

  // approval 广播里带上 project，Android 通知用
  const withProject = async (userId: number, a: Approval) => ({ ...a, project: (await getSession(pool, userId, a.sessionId))?.project ?? '' })
  const pushApproval = async (userId: number, a: Approval, notify: boolean) => broadcast(userId, { type: 'approval', approval: await withProject(userId, a), notify })
  const pushMessage = (userId: number, message: Message) => broadcast(userId, { type: 'message', message })

  /**
   * 会话卡在等授权时，先让项目经理看能不能自己放行。
   * 放行 = 写裁决 + 通知执行器继续，人不再被打扰；判不了 = 把理由挂在记录上交给人。
   * 两种情况都会推送，调用方不必再推一次。
   */
  /** 这条会话关联的任务里，第一份签署过的 Mandate（连同任务）；没有返回 null */
  const mandateOfSession = async (userId: number, sessionId: string): Promise<{ task: Task; mandate: Mandate } | null> => {
    const linked = await tasksForSession(pool, userId, sessionId).catch(() => [])
    for (const t of linked) {
      const mandate = await getMandate(pool, userId, t.id).catch(() => null)
      if (mandate) return { task: t, mandate }
    }
    return null
  }
  /**
   * run.start 要不要带 mandate：仅 auto 档 + 执行器声明了 mandate-v1 + 任务有冻结 Mandate。
   * 老执行器不带（也就不会关 CLI 审批），退回逐条代批。Mandate 签署后不可变，所以排队投递时现取与入队时取等价。
   */
  const mandateField = async (userId: number, machine: string, taskId: number | undefined): Promise<{ mandate?: { id: number; version: number; mode: MandateMode; scope: Mandate['scope']; rulesetVersion: string } }> => {
    if (taskId === undefined || !executors.get(execKey(userId, machine))?.mandateV1) return {}
    if ((await getMandateMode(pool, userId)) !== 'auto') return {}
    const m = await getMandate(pool, userId, taskId)
    return m ? { mandate: { id: m.id, version: m.version, mode: 'auto', scope: m.scope, rulesetVersion: m.rulesetVersion } } : {}
  }
  const refereeHandle = async (userId: number, approval: Approval, machine: string): Promise<void> => {
    const passToHuman = async (rule: string, reason: string, tier = '') => {
      const noted = await annotateApproval(pool, userId, approval.id, rule, reason, tier)
      await pushApproval(userId, noted ?? approval, true)
    }
    const manager = await getManager(pool, userId)
    // 没开代批就按原样推给人，不要往每条审批上写「未开启」这种噪音
    if (!manager.approve.enabled) return pushApproval(userId, approval, true)
    const session = await getSession(pool, userId, approval.sessionId)
    if (!session) return pushApproval(userId, approval, true)

    // 这条审批属于哪个任务：任务自己声明的边界比全局策略更具体，先按它判。
    // 签署过 Mandate 的任务读冻结快照（范围签署后不会再变，内容与任务上的边界一致）
    const linked = await tasksForSession(pool, userId, approval.sessionId).catch(() => [])
    const frozen = (await mandateOfSession(userId, approval.sessionId))?.mandate.scope
    const grants = frozen && hasConstraints(frozen) ? frozen : linked.find(t => hasConstraints(t.constraints))?.constraints
    const verdict = judgeApproval({
      tool: approval.tool, detail: approval.detail, cwd: session.cwd, policy: manager.approve, grants,
    })
    if (verdict.action !== 'allow') return passToHuman(verdict.rule, verdict.reason, verdict.tier)

    // 代批也有配额：一小时内放行太多次，说明 agent 在跑飞，后面的全交给人
    if ((await recentApproveCount(pool, userId)) >= manager.approve.maxPerHour) {
      return passToHuman('quota', '这一小时的代批次数已用完')
    }
    const done = await decideApproval(pool, userId, approval.id, 'allowed', 'manager', verdict.rule, verdict.reason, verdict.tier)
    // 人抢先点了：这条已经处理过，什么都别再发
    if (!done) return
    if (!sendExecutor(userId, machine, { type: 'approval.decide', approvalId: approval.id, decision: 'allow' })) {
      // 执行器断了：退回待处理，别让记录显示「已放行」而实际没人继续
      await reopenApproval(pool, userId, approval.id)
      return passToHuman('offline', '项目经理已放行，但电脑端断开了')
    }
    // 时间线里留一句：谁批的、凭什么，事后能追
    const line = `项目经理已放行：${approval.tool} ${approval.detail.replace(/\s+/g, ' ').slice(0, 200)}（${verdict.reason}）`
    pushMessage(userId, await insertMessage(pool, userId, approval.sessionId, approval.runId, 'approval', line))
    await pushApproval(userId, done, false)
  }
  const pushRun = (userId: number, run: Run) => broadcast(userId, { type: 'run', run })

  const closeWhere = (pred: (c: Conn) => boolean) => {
    for (const c of [...clients, ...executors.values()]) {
      if (!pred(c)) continue
      try {
        c.sock.close(INVALID_LOGIN, '登录已失效')
      } catch {}
    }
  }
  const kick: Kick = {
    authSessions: ids => closeWhere(c => ids.includes(c.authSessionId)),
    user: userId => closeWhere(c => c.userId === userId),
  }

  // 事件按到达顺序串行处理，避免同一会话并发读写
  let chain: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn, fn)
    chain = p.catch(() => {})
    return p
  }
  // 收尾活儿（同步正文、攒任务单）不挡事件上报的响应，但也不能各跑各的：
  // 一次事件上报可能连着好几轮完成，几十个查询同时压上去会把连接池抽干，
  // 后面的接口全在排队。单独一条队列，一次只跑一件。
  let tailChain: Promise<unknown> = Promise.resolve()
  const inBackground = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = tailChain.then(fn, fn)
    tailChain = p.catch(() => {})
    return p
  }

  const pushTask = (userId: number, task: Task) => broadcast(userId, { type: 'task', task })
  // 选了角色：补齐空着的执行工具。执行目录不在这里补——那是派发时按项目目录按机器挑的事
  const roleDefaults = async (userId: number, task: Task, b: Record<string, unknown>): Promise<Task> => {
    if (!('roleId' in b) || task.roleId === null) return task
    const role = await getRole(pool, userId, task.roleId)
    const patch = await applyRole(pool, userId, task, role)
    return saveTask(pool, userId, patch, task.id)
  }
  // 建任务的两条入口共用：「新建任务」和「确认处理意见」走的是同一套补值——
  // 角色决定执行工具；目录不落任务，留给派发时按项目 + 当前机器现挑，才不会把任务钉在某台电脑上。
  // 分成两个入口各写一遍的话，从会话生成的任务和手建的任务迟早会长得不一样。
  const createTaskWithDefaults = async (userId: number, body: Record<string, unknown>): Promise<Task> => {
    let task = await saveTask(pool, userId, body)
    task = await roleDefaults(userId, task, body)
    return task
  }
  // 通知过滤管线：提醒广播和快照里的提醒都带 notify（静音的照常入列，只是不弹通知）
  const checkReminders = async (user?: number) => {
    for (const r of await collectReminders(pool,user)) {
      const notify = await evaluateNotify(pool, r.userId, { kind:'reminder', entityType:r.reminder.entityType, entityId:r.reminder.entityId })
      broadcast(r.userId, {type:'reminder', reminder:{...r.reminder, notify}})
    }
  }
  const syncTask = async (userId: number, sessionId: string, state: Session['state']) => {
    const tasks = await syncTaskForSession(pool,userId,sessionId,state)
    for (const t of tasks) pushTask(userId,t)
    // 预摘要：任务进入待验收时预生成验收摘要（调用点都在 serial 内，几条查询不阻塞）
    if (state === 'done') {
      for (const t of tasks) {
        const digest = await refreshReview(userId,t)
        // 同时往项目近况里记一句：下次派活时项目经理就知道这个项目刚做完什么
        if (t.projectId !== null) {
          await appendBrief(pool,userId,t.projectId,`「${t.title}」${summarize(digest?.lastReply ?? '','已完成',120)}`,t.id)
        }
      }
      // 已经在待验收的任务，挂接会话又跑完一轮：重新生成摘要 / 交付物 / 产物骨架（不改状态、不记近况）
      const moved = new Set(tasks.map(t => t.id))
      for (const t of await tasksForSession(pool,userId,sessionId)) {
        if (t.status === 'review' && !moved.has(t.id)) await refreshReview(userId,t)
      }
    }
  }
  // 生成 / 重新生成验收摘要 + 交付物快照 + 产物骨架，并广播
  const refreshReview = async (userId: number, t: Task) => {
    const digest = await buildReviewDigest(pool,userId,t.id)
    if (digest) broadcast(userId,{type:'task.digest',taskId:t.id,kind:'review',digest})
    // 交付物快照：签署过 Mandate 的任务进入待验收时落一份（重跑覆盖未验收的）
    await createDelivery(pool,userId,t.id,digest).catch(e => app.log.warn({ taskId: t.id, err: String(e) }, '写交付物失败'))
    // 每个任务跑完都要有文档产物：这里用摘要兜底生成一份骨架，执行端以后交的会覆盖它
    const artifact = await buildArtifact(pool,userId,t.id)
    if (artifact) broadcast(userId,{type:'task.artifact',taskId:t.id,artifact})
    return digest
  }
  // 新开任务和基于已有会话新开共用同一条创建、广播、发送和失败处理路径。
  // role 只在「任务派活」时给：模型与上下文随 run.start 一起下发给执行器（老版本执行器忽略这两个字段）。
  // prompt 用来把「实际发给 agent 的内容」和「记录里显示的内容」分开（助手在消息前面拼了输出格式契约）。
  // kind='internal'：AgentHub 自己开的内部会话（角色助手 / 意见细化），身份落库成稳定字段（sessions.kind）。
  async function startSession(userId: number, base: Pick<Session,'agent'|'machine'|'cwd'>, title: string, text: string, mode: Delivery, sessionKey: string, taskId?: number, branchPoint?: string, role?: { model: string | null; instructions: string; modelNote?: string }, prompt?: string, kind?: 'internal') {
    const runId = randomUUID(), pendingId = `${base.agent}${PENDING}${runId}`
    const db = await pool.connect()
    let pending: Session, run: Run, message: Message, task: Task | undefined
    try {
      await db.query('BEGIN')
      pending = await createPendingSession(db,userId,pendingId,base,title,kind)
      run = await createRun(db,userId,runId,pendingId,base.machine,taskId ?? null,{ model: role?.model ?? null, note: role?.modelNote ?? '' })
      message = await insertMessage(db,userId,pendingId,runId,'user',text)
      if (taskId !== undefined) {
        await linkSession(db,userId,taskId,pendingId)
        task = await saveTask(db,userId,{status:'doing'},taskId)
      }
      await db.query('COMMIT')
    } catch (e) { await db.query('ROLLBACK'); throw e } finally { db.release() }
    pushSession(userId,pending,false); pushRun(userId,run); pushMessage(userId,message)
    if (task) pushTask(userId,task)
    const mandate = await mandateField(userId, base.machine, taskId)
    if (!sendExecutor(userId,base.machine,{type:'run.start',runId,sessionId:pendingId,agent:base.agent,sessionKey,cwd:base.cwd,text:prompt ?? text,mode,...(branchPoint ? {branchPoint} : {}),...(role?.model ? {model:role.model} : {}),...(role?.instructions ? {instructions:role.instructions} : {}),...mandate})) {
      const failed = await setRunStatus(pool,userId,runId,'failed','电脑端不在线')
      if (failed) pushRun(userId,failed)
      await abortPending(userId,pendingId,'电脑端不在线')
      // 电脑恰好在这一瞬间掉线：任务已被改成 doing，但没有对应的运行，退回 todo
      if (taskId !== undefined) {
        const reverted = await saveTask(pool,userId,{status:'todo'},taskId).catch(() => undefined)
        if (reverted) pushTask(userId,reverted)
      }
      throw new TaskError('电脑端不在线',409)
    }
    return {runId,sessionId:pendingId,...(task ? {task} : {})}
  }

  /**
   * 这个任务上次派发落在哪个会话上。只认「本任务自己的 run 产生的真实会话」：
   * 手动关联进来的来源会话不算——那不是这个任务跑出来的对话。第一次派发返回 null。
   * 连上一轮的状态一起带回来：上一轮就续不上（会话在本机已经没了）时不能再续它。
   */
  async function lastDispatchSession(userId: number, taskId: number): Promise<(Pick<Session, 'id' | 'agent' | 'machine' | 'cwd' | 'state'> & { status: string; error: string }) | null> {
    const r = await pool.query(
      `SELECT s.id, s.agent, s.machine, s.cwd, s.state, r.status, r.error
         FROM runs r JOIN sessions s ON s.user_id = r.user_id AND s.id = r.session_id
        WHERE r.user_id = $1 AND r.task_id = $2 AND r.session_id IS NOT NULL AND r.session_id NOT LIKE $3
        ORDER BY r.created_at DESC LIMIT 1`,
      [userId, taskId, `%${PENDING}%`],
    )
    return r.rows[0] ?? null
  }

  /**
   * 接着这个任务上次派发的会话继续：不新建会话，直接在原对话里追加这一轮。
   * 时间轴上还是同一个对话，不会又冒出一个同名的新会话。
   * 与 startSession 的区别只在「落到哪条会话上」：这里 sessionId 是已经在用的真实会话，
   * 不需要 pending 会话等待执行器回报 id。
   */
  async function resumeTaskSession(userId: number, task: Task, session: Pick<Session, 'id' | 'agent' | 'machine' | 'cwd'>, text: string, role: { model: string | null; instructions: string; modelNote?: string }) {
    // 同一个会话同时只能有一个运行：在跑时再续就是双写
    if (await activeRun(pool, userId, session.id)) throw new TaskError('这个会话还有一个运行没结束，等它跑完再继续', 409)
    const runId = randomUUID()
    const db = await pool.connect()
    let run: Run, message: Message, saved: Task
    try {
      await db.query('BEGIN')
      run = await createRun(db, userId, runId, session.id, session.machine, task.id, { model: role.model, note: role.modelNote ?? '' })
      message = await insertMessage(db, userId, session.id, runId, 'user', text)
      await linkSession(db, userId, task.id, session.id)
      saved = await saveTask(db, userId, { status: 'doing' }, task.id)
      await db.query('COMMIT')
    } catch (e) { await db.query('ROLLBACK'); throw e } finally { db.release() }
    pushRun(userId, run); pushMessage(userId, message); pushTask(userId, saved)
    const mandate = await mandateField(userId, session.machine, task.id)
    const sent = sendExecutor(userId, session.machine, {
      type: 'run.start', runId, sessionId: session.id, agent: session.agent,
      sessionKey: sessionKeyOf(session.id), cwd: session.cwd, text, mode: 'resume',
      ...(role.model ? { model: role.model } : {}),
      ...(role.instructions ? { instructions: role.instructions } : {}),
      ...mandate,
    })
    if (!sent) {
      const failed = await setRunStatus(pool, userId, runId, 'failed', '电脑端不在线')
      if (failed) pushRun(userId, failed)
      const reverted = await saveTask(pool, userId, { status: 'todo' }, task.id).catch(() => undefined)
      if (reverted) pushTask(userId, reverted)
      throw new TaskError('电脑端不在线', 409)
    }
    return { runId, sessionId: session.id, task: saved }
  }

  // 派活编排：手动「开始」与项目经理自动派发共用这一条路径。
  // 先算清「谁来做（角色/配置→执行工具与模型）、在哪做（电脑+目录）、说什么（首条消息）」，
  // 电脑在线就立刻开跑，离线就入队等它上线（排队逻辑不变）。
  // fallbackRoleId 只在任务自己没挂角色时兜底：项目经理派活时用它指定的那个角色。
  const startTaskDispatch = async (userId: number, taskId: number, b: Record<string, unknown>, fallbackRoleId: number | null = null) => {
    const task = await getTask(pool, userId, taskId)
    // 任务是「谁来做」优先按角色定：任务上指定的 → 派单经理给的建议 → 管这个项目的经理兜底
    const role = (await findRole(pool, userId, task.roleId))
      ?? (await findRole(pool, userId, fallbackRoleId))
      ?? (await pickManagerFor(pool, userId, task.projectId))
    // 项目决定「在哪个项目、这个项目有什么约定」；选中的项目还会带出该角色在这个项目上的经验
    const project = await findProject(pool, userId, task.projectId)
    const online = agentList(userId)
    // 机器先定：显式指定 > 任务上存的 > 唯一在线的那台 > 项目目录登记的那台。
    // 多台在线又都没指明时留空，不替人瞎挑（目录检查之后统一报错）
    let machine = taskText(b.machine ?? task.machine ?? (online.length === 1 ? online[0] : ''), '电脑名', 4000, true)
    // 项目里存着各台电脑的目录，按这次要去的机器挑对应那条，目录才不会串设备
    const dir = await pickProjectDir(pool, userId, project?.id ?? null, machine, online)
    if (!machine && dir?.machine) machine = dir.machine
    // WorkBuddy 只做会话监听，不进派活：老角色 / 老任务里存着 workbuddy 的落到 CodeBuddy
    // （同一份 CLI，能自己 /login 的那份），免得历史数据一编辑就报「请选择有效的执行工具」。
    const requested = b.agent ?? role?.agent ?? task.agent
    const agent = requested === 'workbuddy' ? 'codebuddy' : requested
    if (agent === 'doubao') throw new TaskError('豆包只做状态监听，请在客户端里执行后把会话关联到任务')
    if (!isDispatchAgent(agent)) throw new TaskError('请选择 Claude、Codex、ZCode 或 CodeBuddy')
    // 这台电脑上报过装了哪些工具：明确没装就别往里派，排到天亮也跑不起来。
    // 没上报过（老客户端）不拦，交给执行器自己报错。
    const caps = machine ? capsByMachine.get(execKey(userId, machine)) : undefined
    if (caps?.length && !caps.includes(agent)) {
      throw new TaskError(`${machine} 上没装 ${agent}：换一台电脑，或给这个角色换一个它装了的工具（这台装了 ${caps.join('、')}）`, 409)
    }
    // 目录三级来源：这次请求显式给的 > 任务上存的 > 项目里按机器挑的那条。
    // 一条都没有时不是「格式不对」而是「没地方可去」：这条得说清去哪补。
    // 直接交给 taskText 会抛「项目目录须为1–4000字符」——人看着像自己填错了，其实是项目还没登记目录。
    const pickedCwd = b.cwd ?? task.cwd ?? dir?.cwd ?? ''
    if (typeof pickedCwd === 'string' && !pickedCwd.trim()) throw new TaskError(project
      ? `项目「${project.name}」还没登记目录：去「设置 → 项目 → 编辑」给它加一条（电脑 + 目录），再回来派这单`
      : '这单既没选项目也没填目录：先选一个配过目录的项目，或在任务上选一条目录（设置 → 项目）', 409)
    const cwd = taskText(pickedCwd, '项目目录', 4000)
    // 目录有了、电脑还是空：排进空机器名的队列永远等不到上线，直接说清是「多台没指明」还是「一台都没有」
    if (!machine) throw new TaskError(online.length > 1
      ? `有 ${online.length} 台电脑在线（${online.join('、')}）：在任务上指定一台再派`
      : '没有可派的电脑：打开要干活的那台电脑上的 AgentHub，或在任务上指定电脑', 409)
    // 开跑方式：任务上记着「第一次接着哪个会话」（确认任务单时定的），请求里显式给了就用请求的。
    // 能不能续按最终的工具 / 电脑 / 目录现算——角色可能被改过，续不上就退回新会话，不硬来。
    const want: Delivery = b.delivery === 'fork' || b.delivery === 'fresh' ? b.delivery : task.startMode
    const forkFrom = typeof b.forkFrom === 'string' ? b.forkFrom : task.forkFrom
    let mode: Delivery = 'fresh', sessionKey = '', deliveryReason = '新建会话，从这个任务开始'
    if (want === 'fork') {
      const src = forkFrom ? await getSession(pool, userId, forkFrom).catch(() => null) : null
      const plan = planDelivery('fork', src ? forkInfo(src) : NO_FORK, { agent: agent ?? '', machine, cwd })
      mode = plan.mode
      deliveryReason = plan.reason
      // 会话键是 agent 自己那半截 id（claude:xxx → xxx）；拼不出来就别假装能续
      if (mode === 'fork' && src) sessionKey = sessionKeyOf(src.id)
      if (!sessionKey) mode = 'fresh'
    }
    // 同一任务被反复派发（失败重试、自动派发、人工再点开始）默认接着上次派发出来的会话继续：
    // 每次都 fresh 会在本机多开一个同名对话，时间轴上看就像同一件事重复了好几遍。
    // 只在本该从零开跑时考虑；人明确要求新会话（delivery=fresh）就照办。
    // 没有目录就不续：执行器会落到 AgentHub 默认工作目录，claude 按目录存会话，肯定找不到原对话。
    let resumeFrom: Pick<Session, 'id' | 'agent' | 'machine' | 'cwd' | 'state'> | null = null
    if (mode === 'fresh' && b.delivery !== 'fresh' && cwd) {
      const prev = await lastDispatchSession(userId, task.id)
      // 上一轮就续不上它（会话在本机已经没了）：别再撞同一堵墙，直接新开一个——
      // 新会话会成为「上次派发的会话」，之后的派发再接着它继续。
      if (prev && !(prev.status === 'failed' && missingSessionError(prev.error))) {
        const plan = planDelivery('resume', forkInfo(prev), { agent: agent ?? '', machine, cwd })
        mode = plan.mode
        deliveryReason = plan.reason
        if (mode === 'resume') {
          // 会话键是 agent 自己那半截 id：入队时也靠它找回这条会话
          sessionKey = sessionKeyOf(prev.id)
          if (sessionKey) resumeFrom = prev
          else mode = 'fresh'
        }
      }
    }
    // 员工记忆：项目内的经验优先，其次是跨项目的通用经验；拼进系统提示一起下发
    const memories = role ? await pickMemories(pool, userId, role.id, task.projectId) : []
    // 项目近况：最近几条任务结论，让接手的人知道这个项目眼下到哪一步了
    const recent = await recentBrief(pool, userId, task.projectId)
    // 发单时正文可以留空：项目经理在这儿补一份骨架并落库，执行端才不会只拿到一个标题。
    // 只补空正文，人写过的一个字都不动。
    const filled = task.autoDispatch && !task.notes.trim()
      ? composeTicket({
        title: task.title,
        project: project?.name ?? '',
        brief: project?.brief ?? '',
        recent,
        role: role ? [role.name, role.title].filter(Boolean).join(' · ') : '',
        cwd,
      })
      : ''
    if (filled) pushTask(userId, await saveTask(pool, userId, { notes: filled }, task.id))
    // 备注里的 attachment:ID 引用对执行者没有意义，换成引用里的文字再发
    const text = taskText(b.text ?? (filled || readableNotes(task.notes) || task.title), '第一条消息', 8000)
    const instructions = [
      composeInstructions({
        role: role ? { name: role.name, title: role.title, context: role.context } : { name: '', title: '', context: '' },
        project,
        recent,
        memories: memories.map(m => m.content),
      }),
      // 任务自己声明的边界：一开始就告诉它，省得做一半被卡住
      boundaryLine(task.constraints),
      DECISION_RULE,
    ].filter(Boolean).join('\n\n')
    // 模型谁定：角色写了就听角色的；没写就由项目经理按任务的复杂度，在同工具里挑一档。
    // 挑中的模型和理由一起落进 run，事后能回答「这轮为什么用 opus」。
    const chosen = pickDispatchModel({
      agent,
      roleModel: roleModel(role),
      task: {
        title: task.title,
        notes: filled || readableNotes(task.notes) || task.title,
        checklist: task.checklist,
        constraints: task.constraints,
        priority: task.priority,
      },
    })
    const dispatch = { model: chosen.model, instructions, modelNote: chosen.note }
    // 开工 = 签署 Mandate：到这里派发参数都已校验通过，范围在此冻结（已签署过的原样返回）。
    // 排队和立刻开跑都算开工；run.start 里带不带 mandate 在真正发送时才按模式与执行器能力决定。
    await signMandate(pool, userId, task.id, task.constraints, 'user')
    // 开跑方式只用一次：无论排队还是立刻开跑，也无论最后按 fork 还是 fresh 跑，
    // 都在这儿清掉——显式请求 fresh 时不清，重试就会又续回老上下文
    const settle = async () => {
      if (task.startMode === 'fresh' && !task.forkFrom) return
      await saveTask(pool, userId, { startMode: 'fresh', forkFrom: null }, task.id)
        .catch(e => app.log.warn({ taskId: task.id, err: String(e) }, '清除开跑方式失败，重试可能续回老上下文'))
    }
    // 电脑离线不再直接失败：入队，等那台电脑上线后自动派发（派给谁、发什么、怎么开场都定下来了）
    if (!executors.has(execKey(userId, machine))) {
      await enqueueDispatch(pool, userId, task.id, { machine, agent, cwd, text, mode, sessionKey, ...dispatch })
      await settle()
      const queued = await saveTask(pool, userId, { agent, machine, cwd }, task.id)
      pushTask(userId, queued)
      return { queued: true, task: queued, delivery: { mode, reason: deliveryReason }, model: chosen.model, modelNote: chosen.note }
    }
    // 手动派发优先于排队：同一任务曾在队列里就作废掉，避免重复投递
    if (await dequeueDispatch(pool, userId, task.id)) pushTask(userId, await getTask(pool, userId, task.id))
    // 续写原会话：没有新会话要建，直接进同一个对话。执行器太旧的判断按「这台电脑」来。
    const resumeTarget = mode === 'resume' ? resumeFrom : null
    const res = resumeTarget
      ? await resumeTaskSession(userId, task, resumeTarget, text, dispatch)
      : await startSession(userId, { agent, machine, cwd }, task.title, text, mode, sessionKey, task.id, undefined, dispatch)
    await settle()
    // 执行器太旧：模型和上下文会随 run.start 发过去但被忽略，得让用户知道角色没真正生效
    const targetMachine = resumeTarget ? resumeTarget.machine : machine
    const degraded = !executors.get(execKey(userId, targetMachine))?.roleV1 && !!(dispatch.model || dispatch.instructions)
    if (!degraded) await markMemoriesUsed(pool, memories.map(m => m.id))
    const delivery = { mode, reason: deliveryReason }
    const used = { queued: false, delivery, model: chosen.model, modelNote: chosen.note }
    return degraded ? { ...res, ...used, roleDegraded: true } : { ...res, ...used }
  }

  // 电脑上线后把排队的活按入队顺序投递；失败累计次数，超过上限就放弃并记录
  async function drainQueue(userId: number, machine: string) {
    for (const item of await queuedFor(pool, userId, machine, queueDrainLimit)) {
      if (!executors.has(execKey(userId, machine))) return
      // 入队时定的「接着原会话」到真投递可能隔了几小时：原会话可能又在跑或被删了，投递前重新判定
      let mode = item.mode as Delivery, sessionKey = item.sessionKey as string
      let resumeSrc: Session | null = null
      if (mode === 'fork' || mode === 'resume') {
        const want = mode
        const src = sessionKey ? await getSession(pool, userId, `${item.agent}:${sessionKey}`).catch(() => null) : null
        const plan = planDelivery(want, src ? forkInfo(src) : NO_FORK, { agent: item.agent as string, machine, cwd: item.cwd as string })
        if (plan.mode !== want) {
          mode = 'fresh'; sessionKey = ''
          app.log.warn({ taskId: item.taskId, reason: plan.reason }, '排队投递复核：续不上原会话，退回新会话')
          await logAuto(pool, userId, item.taskId, 'dispatched', null, `排队复核退回新会话：${plan.reason}`)
        } else if (src) {
          sessionKey = sessionKeyOf(src.id)
          if (mode === 'resume') resumeSrc = src
        }
      }
      let ok = false
      try {
        // 续写原会话不建新会话；其余方式照旧新建一个（fork / fresh）
        if (resumeSrc) await resumeTaskSession(userId, await getTask(pool, userId, item.taskId), resumeSrc, item.text, { model: item.model, instructions: item.instructions, modelNote: item.modelNote })
        else await startSession(userId, { agent: item.agent as Session['agent'], machine, cwd: item.cwd }, item.title, item.text, mode, sessionKey, item.taskId, undefined, { model: item.model, instructions: item.instructions, modelNote: item.modelNote })
        ok = true
      } catch (e) {
        const attempts = await bumpAttempts(pool, userId, item.taskId)
        app.log.warn({ taskId: item.taskId, attempts, err: String(e) }, '排队派发失败')
        if (attempts >= queueMaxAttempts) {
          await dequeueDispatch(pool, userId, item.taskId)
          app.log.warn({ taskId: item.taskId }, '排队派发连续失败，已放弃')
        }
      }
      if (ok) await dequeueDispatch(pool, userId, item.taskId)
      const task = await getTask(pool, userId, item.taskId).catch(() => undefined)
      if (task) pushTask(userId, task)
    }
  }

  // 执行器掉线（或被新连接顶掉）：它名下的 run 标 failed，pending 授权标 expired
  async function dropExecutor(userId: number, machine: string) {
    const runs = await failActiveRuns(pool, userId, machine, '电脑端断开')
    for (const r of runs) {
      pushRun(userId, r)
      if (r.sessionId) await abortPending(userId, r.sessionId, r.error)
    }
    const expired = await expireApprovalsOfRuns(
      pool,
      userId,
      runs.map(r => r.id),
    )
    for (const a of expired) await pushApproval(userId, a, false)
    // Claude 终端会话的 hook 审批没有 run：按机器过期，电脑端 hook 那边会自己放弃
    for (const a of await expireHookApprovalsOfMachine(pool, userId, machine)) await pushApproval(userId, a, false)
    for (const [id, w] of historyWaits) {
      if (w.userId === userId && w.machine === machine) {
        historyWaits.delete(id)
        w.resolve({ messages: [], error: '电脑端断开' })
      }
    }
    for (const [id, w] of fileWaits) {
      if (w.userId === userId && w.machine === machine) {
        fileWaits.delete(id)
        w.resolve({ error: '电脑端断开' })
      }
    }
  }

  /** 向电脑端要一个项目内文件的文本（file.request 往返）。null = 没及时回 */
  async function requestFile(userId: number, machine: string, cwd: string, path: string): Promise<FileResult | null> {
    if (!executors.has(execKey(userId, machine))) return { error: '电脑端不在线' }
    const requestId = randomUUID()
    const waiting = new Promise<FileResult | null>(resolve => {
      const timer = setTimeout(() => {
        fileWaits.delete(requestId)
        resolve(null)
      }, historyTimeoutMs)
      fileWaits.set(requestId, {
        userId,
        machine,
        resolve: r => {
          clearTimeout(timer)
          resolve(r)
        },
      })
    })
    if (!sendExecutor(userId, machine, { type: 'file.request', requestId, cwd, path })) {
      fileWaits.delete(requestId)
      return { error: '电脑端不在线' }
    }
    return waiting
  }

  /** 向电脑端要一份原生日志（history.request 往返）。null = 电脑端没及时回 */
  async function requestNativeHistory(userId: number, session: Session): Promise<HistoryResult | null> {
    if (!executors.has(execKey(userId, session.machine))) return { messages: [], error: '电脑端不在线' }
    const requestId = randomUUID()
    const waiting = new Promise<HistoryResult | null>(resolve => {
      const timer = setTimeout(() => {
        historyWaits.delete(requestId)
        resolve(null)
      }, historyTimeoutMs)
      historyWaits.set(requestId, {
        userId,
        machine: session.machine,
        resolve: r => {
          clearTimeout(timer)
          resolve(r)
        },
      })
    })
    const sent = sendExecutor(userId, session.machine, {
      type: 'history.request',
      requestId,
      agent: session.agent,
      sessionKey: session.id.slice(session.id.indexOf(':') + 1),
      cwd: session.cwd,
    })
    if (!sent) {
      historyWaits.delete(requestId)
      return { messages: [], error: '电脑端不在线' }
    }
    return waiting
  }

  /**
   * 拉一次正文并整段替换库里的记录，成功后通知在线客户端重载。
   * 只读监听类（WorkBuddy）的正文只在电脑上，服务端库里可能停在上一轮。
   */
  async function syncNativeHistory(userId: number, session: Session): Promise<{ messages: Message[] } | { error: string; code: number }> {
    const result = await requestNativeHistory(userId, session)
    if (!result) return { error: '电脑端没有及时返回历史记录', code: 504 }
    if (result.error) return { error: result.error, code: 502 }
    const items = (result.messages ?? [])
      // 空文本但带图的消息（Codex 生成图）是真实对话，不能当空消息丢掉
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' &&
        (m.text.trim() !== '' || (historyImages(m.images)?.length ?? 0) > 0))
      .map(m => ({
        role: m.role,
        text: m.text,
        sourceId: nativeKey(m.sourceId) ?? undefined,
        branchPoint: nativeKey(m.branchPoint) ?? undefined,
        // 原生日志的真实时间；老电脑端不发这个字段，服务端会退回复用库里已有时间
        at: typeof m.at === 'string' && !Number.isNaN(Date.parse(m.at)) ? m.at : undefined,
        // Codex 的生成图/附图转成的 data URL；老电脑端不发这个字段
        images: historyImages(m.images),
      }))
    // 电脑端返回空列表时绝不能整体替换：replaceHistory 先删后插，会把库里已有的消息清空。
    // 老版本桌面端仍可能返回空数组，服务端这里兜住，明确报错并保留原记录。
    if (!items.length) return { error: '电脑端没有读到对话内容，已保留原有记录', code: 502 }
    const messages = await serial(() => replaceHistory(pool, userId, session.id, items))
    broadcast(userId, { type: 'session.history', sessionId: session.id })
    return { messages }
  }

  // 拿到真实 id 之前 run 就结束了：临时会话标 aborted 并提醒（走通知过滤管线）
  async function abortPending(userId: number, sessionId: string, error: string) {
    if (!isPendingId(sessionId)) return
    const s = await abortPendingSession(pool, userId, sessionId, error || '启动失败')
    if (!s) return
    const notify = await evaluateNotify(pool, userId, { kind:'session', agent:s.agent, state:'aborted', sessionId:s.id })
    pushSession(userId, s, notify)
  }

  // 鉴权：/health、/auth/login、/auth/register、/register 页面、/admin 页面和 /admin/* 接口（它们自己有 adminGuard）、Web 前端静态路径免登录；其它都要设备会话 token
  app.decorateRequest('userId', 0)
  app.decorateRequest('authSessionId', 0)
  app.addHook('onRequest', async (req, reply) => {
    // 没有对应路由的请求交给 404 处理，不要先返回 401
    if (req.method === 'OPTIONS' || req.is404) return
    const path = req.url.split('?')[0]
    if (path === '/health' || path === '/auth/login' || path === '/auth/register' || path === '/register' || path === '/admin' || path.startsWith('/admin/')) return
    // Web 前端（只放行确切的前端路径，静态目录之外的未知路径照样 404，不放大免鉴权面）
    if (isWebPath(path)) return
    const isWs = path === '/ws'
    const token = isWs ? new URL(req.url, 'http://x').searchParams.get('token') : bearer(req)
    const r = await authenticate(pool, token)
    if ('error' in r) return reply.code(401).send({ error: r.error })
    req.userId = r.userId
    req.authSessionId = r.authSessionId
  })

  app.get('/health', async () => ({ ok: true }))

  app.post('/events', async (req, reply) => {
    const body = req.body as { events?: unknown }
    if (!body || !Array.isArray(body.events) || body.events.length > 100) return reply.code(400).send({ error: 'events 必须是不超过 100 条的数组' })
    const events = body.events.map(parseEvent)
    if (events.some(e => !e)) return reply.code(400).send({ error: '事件格式不对' })
    let accepted = 0
    for (const ev of events as EventIn[]) {
      const res = await serial(async () => {
        const r = await applyEvent(pool,req.userId,ev)
        if (r) {
          // 通知过滤管线（Fast Path）：底层判定可通知后，再过账号规则；静音的照常入列
          // 角色助手的会话不弹通知：人就等在面板前，回话几秒后自己会看到
          const notify = r.notify && r.session.kind !== 'internal'
            ? await evaluateNotify(pool, req.userId, { kind:'session', agent:r.session.agent, state:r.session.state as 'done'|'aborted'|'waiting', sessionId:r.session.id })
            : false
          pushSession(req.userId,r.session,notify)
          // 正文跟着事件上来（WorkBuddy）：直接落库，不依赖「电脑端在线」。
          // 插进去了才通知界面重载，重复上报不发多余广播。
          if (ev.messages?.length) {
            const added = await appendEventMessages(pool, req.userId, r.session.id, ev.messages, new Date(ev.at))
              .catch(e => { app.log.error(e, '落库会话正文失败'); return 0 })
            if (added) broadcast(req.userId, { type: 'session.history', sessionId: r.session.id })
          }
          // 还有在跑的运行（比如 agent 放出后台子代理后回了句「等通知」）：hook 的 done 不转任务，
          // 由执行器的 run.status done 来转；running 迁移照常
          const runBusy = r.session.state === 'done' && !!(await activeRun(pool, req.userId, r.session.id))
          if (!runBusy) await syncTask(req.userId,r.session.id,r.session.state)
          // 会话跑完：只有挂了未完成任务的会话才攒处理意见（generateProposal 里把关），不挂任务的不产单。
          // 补报的历史（quiet）不生成；角色助手和细化会话本身也不生成，否则「问角色」也会产出一条待办，
          // 细化还会无限套娃。WorkBuddy 的正文只在电脑上：先把这一轮的回复同步进库，再按最新回复攒任务单。
          // 顺序反了就是「任务单先冒出来、最新回复还停在上一轮」，标题也会从旧回复里摘。
          if (r.session.state === 'done' && !ev.quiet && r.session.kind !== 'internal') {
            const done = r.session
            // 两段式：这一段只攒一条简短建议（标题 + 执行人），不叫模型——
            // 人点「生成任务单」才展开全文并让项目经理细化，省掉「跑完就甩一张看不完的长单」。
            const draft = async () => {
              const proposal = await generateProposal(pool, req.userId, done, done.eventAt)
                .catch(e => { app.log.error(e, '生成处理意见失败'); return null })
              if (!proposal) return
              broadcast(req.userId, { type: 'proposal', proposal })
            }
            if (done.agent === 'workbuddy') {
              // 同步要等电脑端回话（最多 10s），放后台跑，别把这次事件上报的响应拖住
              void inBackground(async () => {
                await syncNativeHistory(req.userId, done).catch(e => app.log.error(e, '同步会话正文失败'))
                await draft()
              })
            } else {
              void inBackground(draft)
            }
          }
          // Watchdog：反复失败达到阈值时提醒一次（running 清零计数）
          if ((ev.state === 'aborted' || ev.state === 'running') && !ev.quiet &&
              spree.record(req.userId, r.session.id, ev.state)) {
            broadcast(req.userId, { type:'watchdog', issue:'abort-spree', session:r.session })
          }
        }
        return r
      })
      if (!res) continue
      accepted++
    }
    return { accepted }
  })

  app.get('/sessions', async req => {
    const q = req.query as { all?: string }
    return { sessions: await listSessions(pool, req.userId, q.all === '1') }
  })

  // 单查一个会话：快照只推「24 小时内且没结束」的会话，任务/日历里引用的旧会话
  // 不在前端列表里，按 id 补一次才能判断是「已结束」还是「真的删了」。
  app.get('/sessions/:id', async (req, reply) => {
    const session = await getSession(pool, req.userId, (req.params as { id: string }).id)
    if (!session) return reply.code(404).send({ error: '会话不存在' })
    return { session }
  })

  // ---------- 目标与任务（所有变更与执行器事件串行） ----------
  app.get('/goals', async req => serial(async () => ({goals:await listGoals(pool,req.userId)})))
  app.get('/tasks', async req => serial(async () => ({tasks:await listTasks(pool,req.userId)})))
  app.post('/reminders/:id/ack', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    await ackReminder(pool,req.userId,id)
    broadcast(req.userId,{type:'reminder.acked',id})
    return {ok:true}
  }))
  // 账号级通知规则：agent 静音、免打扰时段、最低优先级（Fast Path）；审批与等待授权不受影响
  app.get('/notify/settings', async req => ({ settings: await getSettings(pool, req.userId) }))
  app.patch('/notify/settings', async req => serial(async () => {
    const settings = await saveSettings(pool, req.userId, req.body)
    broadcast(req.userId, { type: 'notify.settings', settings })
    return { settings }
  }))
  // 账号级界面偏好（agent 头像）：改了推给同账号所有设备，电脑手机一起换
  app.get('/prefs', async req => ({ prefs: await getPrefs(pool, req.userId) }))
  app.patch('/prefs', async req => serial(async () => {
    const prefs = await savePrefs(pool, req.userId, req.body)
    broadcast(req.userId, { type: 'prefs', prefs })
    return { prefs }
  }))
  // 角色 / 项目 / 项目经理设置改了：推给同账号所有设备，各自重拉（任务页的下拉、筛选、头像都靠这几份清单）。
  // 写接口散在好几处（含助手草稿确认建角色），统一在响应后判断，不在每个路由里各写一遍
  const CATALOG_ROUTES: [RegExp, 'roles' | 'projects'][] = [
    [/^\/roles(\/:id)?$/, 'roles'],
    [/^\/assistant\/drafts\/:id\/confirm$/, 'roles'],
    [/^\/dispatch\/manager$/, 'roles'],
    [/^\/projects(\/:id)?$/, 'projects'],
  ]
  app.addHook('onResponse', async (req, reply) => {
    if (req.method === 'GET' || reply.statusCode >= 400 || !req.userId) return
    const hit = CATALOG_ROUTES.find(([re]) => re.test(req.routeOptions.url ?? ''))
    if (hit) broadcast(req.userId, { type: 'catalog', kind: hit[1] })
  })
  // 角色：谁来做（执行工具）+ 用什么模型 + 按什么准则（上下文）
  app.get('/roles', async req => serial(async () => ({ roles: await listRoles(pool, req.userId) })))
  app.post('/roles', async req => serial(async () => ({ role: await saveRole(pool, req.userId, req.body) })))
  app.patch('/roles/:id', async req => serial(async () => ({
    role: await saveRole(pool, req.userId, req.body, entityId((req.params as {id:string}).id)),
  })))
  app.delete('/roles/:id', async req => serial(async () => {
    // 角色删掉后任务上的角色引用被置空（执行工具 / 电脑 / 目录都留着），这些任务要推一次
    const affected = await deleteRole(pool, req.userId, entityId((req.params as {id:string}).id))
    for (const taskId of affected) pushTask(req.userId, await getTask(pool, req.userId, taskId))
    return { ok: true }
  }))
  // 角色记忆：员工的经验条目。projectId 不传 = 全部；传 null = 只列跨项目的通用经验
  app.get('/roles/:id/memories', async req => serial(async () => {
    const roleId = entityId((req.params as {id:string}).id)
    await getRole(pool, req.userId, roleId)
    const q = (req.query ?? {}) as { projectId?: string }
    const scope = q.projectId === undefined ? undefined : q.projectId === '' || q.projectId === 'null' ? null : entityId(q.projectId)
    return { memories: await listMemories(pool, req.userId, roleId, scope) }
  }))
  app.post('/roles/:id/memories', async req => serial(async () => {
    const roleId = entityId((req.params as {id:string}).id)
    await getRole(pool, req.userId, roleId)
    const b = object(req.body ?? {})
    const projectId = b.projectId === undefined || b.projectId === null ? null : entityId(b.projectId)
    const memory = await addMemory(pool, req.userId, roleId, projectId, b.content as string, 'manual')
    return { memory }
  }))
  app.patch('/roles/:id/memories/:memoryId', async req => serial(async () => {
    const p = req.params as {id:string;memoryId:string}
    return { memory: await updateMemory(pool, req.userId, entityId(p.id), entityId(p.memoryId), req.body) }
  }))
  app.delete('/roles/:id/memories/:memoryId', async req => serial(async () => {
    const p = req.params as {id:string;memoryId:string}
    await deleteMemory(pool, req.userId, entityId(p.id), entityId(p.memoryId))
    return { ok: true }
  }))
  // ---------- 角色助手：一句话 → agent 出草稿 → 人确认才落库 ----------
  // 派活通道复用：助手对话就是一个真实会话（ram 里跑在用户自己的电脑上），
  // 服务端只额外记住「这个会话属于助手」，好把 agent 回的 JSON 认成草稿。
  app.get('/assistant', async req => serial(async () => {
    const thread = await getThread(pool, req.userId)
    const [messages, drafts, run, roles] = await Promise.all([
      thread?.sessionId ? listMessages(pool, req.userId, thread.sessionId, 100) : Promise.resolve([]),
      thread ? listDrafts(pool, req.userId, thread.id) : Promise.resolve([]),
      thread?.lastRunId ? getRun(pool, req.userId, thread.lastRunId) : Promise.resolve(null),
      listRoles(pool, req.userId),
    ])
    const online = agentList(req.userId)
    return {
      thread,
      messages,
      drafts,
      // 正在等 agent 回话：界面据此显示「思考中」并锁住输入框
      pending: !!run && (run.status === 'queued' || run.status === 'running'),
      runError: run && run.status === 'failed' ? run.error : '',
      online,
      // 不给工作目录建议：建角色跟目录无关，一律交给电脑端用 <文档>/AgentHub
      suggestion: {
        agent: thread?.agent ?? 'claude',
        machine: thread?.machine ?? (online.length === 1 ? online[0] : ''),
      },
      roles: roles.length,
    }
  }))
  // 开新对话：清掉旧 thread（旧草稿一并没了），重新派一次
  app.post('/assistant/start', async req => serial(async () => {
    const b = object(req.body ?? {})
    const request = taskText(b.text, '需求', 4000)
    const machine = taskText(b.machine, '电脑名', 200)
    // 先确认电脑在线再动旧 thread：开新对话会连草稿一起清掉，别因为一台离线电脑白丢历史
    if (!executors.has(execKey(req.userId, machine))) throw new TaskError('那台电脑不在线，先在电脑上打开 AgentHub', 409)
    // 目录留空 = 用电脑端自己的默认工作目录（<文档>/AgentHub，卸载重装也还在）
    const cwd = typeof b.cwd === 'string' ? b.cwd : ''
    const thread = await startThread(pool, req.userId, { agent: b.agent, machine, cwd })
    const roles = await listRoles(pool, req.userId)
    const prompt = openingMessage({
      request,
      roles: roles.map(r => ({ name: r.name, title: r.title })),
    })
    const res = await startSession(
      req.userId, { agent: thread.agent, machine: thread.machine, cwd: thread.cwd },
      `${ASSISTANT_TITLE}${request.slice(0, 40)}`, request, 'fresh', '', undefined, undefined, undefined, prompt, 'internal',
    )
    await markDispatch(pool, req.userId, res.runId)
    return { thread: await getThread(pool, req.userId), runId: res.runId }
  }))
  // 追问：同一条会话续聊，契约已经在上下文里了，消息前面只补一句提醒
  app.post('/assistant/reply', async req => serial(async () => {
    const thread = await getThread(pool, req.userId)
    if (!thread?.sessionId) throw new TaskError('还没开始对话', 409)
    const request = taskText(object(req.body ?? {}).text, '需求', 4000)
    const session = await getSession(pool, req.userId, thread.sessionId)
    if (!session) throw new TaskError('助手会话已经不在了，重新开始一次', 409)
    if (!executors.has(execKey(req.userId, session.machine))) throw new TaskError('那台电脑不在线', 409)
    if (await activeRun(pool, req.userId, session.id)) throw new TaskError('上一句还在想，等它回完再说', 409)
    const prev = await lastRunModel(pool, req.userId, session.id)
    const run = await createRun(pool, req.userId, randomUUID(), session.id, session.machine, null, prev)
    const message = await insertMessage(pool, req.userId, session.id, run.id, 'user', request)
    await markDispatch(pool, req.userId, run.id)
    pushRun(req.userId, run)
    pushMessage(req.userId, message)
    const sent = sendExecutor(req.userId, session.machine, {
      type: 'run.start', runId: run.id, sessionId: session.id, agent: session.agent,
      sessionKey: session.id.slice(session.id.indexOf(':') + 1), cwd: session.cwd,
      text: followupMessage(request), mode: 'resume',
      ...(prev.model ? { model: prev.model } : {}),
    })
    if (!sent) {
      const failed = await setRunStatus(pool, req.userId, run.id, 'failed', '电脑端不在线')
      if (failed) pushRun(req.userId, failed)
      throw new TaskError('电脑端不在线', 409)
    }
    return { runId: run.id }
  }))
  // 确认：用户可能改过字段，改过的键以界面为准，其余按草稿原值，最终仍走 saveRole 的校验
  app.post('/assistant/drafts/:id/confirm', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    const draft = await getDraft(pool, req.userId, id)
    if (draft.status !== 'pending') throw new TaskError('这张草稿已经处理过了', 409)
    const base = draft.draft ?? { name: '', title: '', agent: null, model: null, context: '', tools: [] }
    const role = await saveRole(pool, req.userId, { ...base, ...draftPatch(req.body) })
    const updated = await markDraft(pool, req.userId, id, 'created', role.id)
    return { role, draft: updated }
  }))
  app.post('/assistant/drafts/:id/discard', async req => serial(async () => ({
    draft: await markDraft(pool, req.userId, entityId((req.params as {id:string}).id), 'discarded'),
  })))
  // 重开：连会话一起放掉，助手记录里不再有这条
  app.post('/assistant/reset', async req => serial(async () => {
    await resetThread(pool, req.userId)
    return { ok: true }
  }))
  // 可选电脑：项目配置里的下拉项——在线执行器 + 这个账号用过的机器，离线也列出来
  app.get('/machines', async req => serial(async () => ({ machines: await listMachines(pool, req.userId, agentList(req.userId), capsOfUser(req.userId), listeningList(req.userId)) })))
  // 电脑改名：本机名一变，旧名下的会话 / 运行 / 项目目录一起挪过去，别留一台「不存在的电脑」
  app.post('/machines/rename', async req => serial(async () => {
    const b = object(req.body ?? {})
    const res = await renameMachine(pool, req.userId, b.from, b.to)
    // 能力清单跟着改名一起挪：不然改完名到这台电脑重连之前，它看起来像「没上报过工具」
    const from = typeof b.from === 'string' ? b.from.trim() : ''
    const to = typeof b.to === 'string' ? b.to.trim() : ''
    const caps = from && to && from !== to ? capsByMachine.get(execKey(req.userId, from)) : undefined
    if (caps) {
      capsByMachine.set(execKey(req.userId, to), caps)
      capsByMachine.delete(execKey(req.userId, from))
    }
    return res
  }))
  // 项目：一个代码库的身份与背景知识，目录列表（每台电脑一条）也挂在它身上
  app.get('/projects', async req => serial(async () => ({ projects: await listProjects(pool, req.userId) })))
  app.post('/projects', async req => serial(async () => ({ project: await saveProject(pool, req.userId, req.body) })))
  app.patch('/projects/:id', async req => serial(async () => ({
    project: await saveProject(pool, req.userId, req.body, entityId((req.params as {id:string}).id)),
  })))
  app.delete('/projects/:id', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    // 项目删掉后任务上的归属被置空，这些任务要推一次才能看到变化
    const affected = (await listTasks(pool, req.userId)).filter(t => t.projectId === id).map(t => t.id)
    await deleteProject(pool, req.userId, id)
    for (const taskId of affected) pushTask(req.userId, await getTask(pool, req.userId, taskId))
    return { ok: true }
  }))
  app.get('/projects/:id', async req => serial(async () => ({
    project: await getProject(pool, req.userId, entityId((req.params as {id:string}).id)),
  })))
  // 项目近况：任务完成时自动追加，也可人手写一条/删掉写错的。派活时取最近几条注入提示
  app.get('/projects/:id/brief', async req => serial(async () => ({
    entries: await listBrief(pool, req.userId, entityId((req.params as {id:string}).id)),
  })))
  app.post('/projects/:id/brief', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    await getProject(pool, req.userId, id)
    const b = object(req.body ?? {})
    await appendBrief(pool, req.userId, id, taskText(b.text, '近况', 240))
    return { entries: await listBrief(pool, req.userId, id) }
  }))
  app.delete('/projects/:id/brief/:entryId', async req => serial(async () => {
    const p = req.params as {id:string;entryId:string}
    const id = entityId(p.id)
    await deleteBrief(pool, req.userId, id, entityId(p.entryId))
    return { entries: await listBrief(pool, req.userId, id) }
  }))
  app.post('/goals', async req => serial(async () => {
    const goal = await saveGoal(pool,req.userId,req.body)
    broadcast(req.userId,{type:'goal',goal}); return {goal}
  }))
  app.patch('/goals/:id', async req => serial(async () => {
    const goal = await saveGoal(pool,req.userId,req.body,entityId((req.params as {id:string}).id))
    broadcast(req.userId,{type:'goal',goal}); return {goal}
  }))
  app.delete('/goals/:id', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    const affected = (await listTasks(pool,req.userId)).filter(t => t.goalId === id)
    await deleteGoal(pool,req.userId,id)
    broadcast(req.userId,{type:'goal.removed',id})
    for (const t of affected) pushTask(req.userId,await getTask(pool,req.userId,t.id))
    return {ok:true}
  }))
  app.post('/tasks', async req => serial(async () => {
    // 三条补值链（角色 → 项目 → 配置）与「确认处理意见」共用，见 createTaskWithDefaults
    const task = await createTaskWithDefaults(req.userId, object(req.body ?? {}))
    pushTask(req.userId,task); return {task}
  }))
  app.patch('/tasks/:id', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    const b = object(req.body ?? {})
    // 备注里的附件引用必须指向这个任务自己的附件：指错了渲染出来是坏图，事后也查不出原因
    if (typeof b.notes === 'string') await assertRefs(pool,req.userId,id,b.notes)
    let task = await saveTask(pool,req.userId,req.body,id)
    // 只有这次请求显式换了角色才套用，避免每次编辑都重算
    task = await roleDefaults(req.userId, task, b)
    // 标记完成时收尾手动计时的执行记录，日历才能看到真实的结束时间
    if ((req.body as {status?:unknown}|null)?.status === 'done')
      for (const r of await closeTaskRuns(pool,req.userId,id,'done')) pushRun(req.userId,r)
    // 手动推进到待验收/已完成也补一份产物：不依赖会话事件，「每个任务都有文档」才成立
    if (b.status === 'review') await createDelivery(pool,req.userId,id,(await getDigests(pool,req.userId,id)).review ?? {}).catch(() => null)
    if (b.status === 'review' || b.status === 'done') {
      const artifact = await buildArtifact(pool,req.userId,id)
      if (artifact) broadcast(req.userId,{type:'task.artifact',taskId:id,artifact})
      // 项目近况：同一任务只记一条（唯一索引兜住），已由会话完成写过时这里不会重复
      if (b.status === 'done' && task.projectId !== null) await appendBrief(pool,req.userId,task.projectId,`「${task.title}」已完成`,id)
    }
    pushTask(req.userId,task); return {task}
  }))
  app.delete('/tasks/:id', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    await deleteTask(pool,req.userId,id)
    broadcast(req.userId,{type:'task.removed',id}); return {ok:true}
  }))
  app.post('/tasks/:id/sessions', async req => serial(async () => {
    const task = await linkSession(pool,req.userId,entityId((req.params as {id:string}).id),taskText(object(req.body).sessionId,'会话 ID',200))
    pushTask(req.userId,task); return {task}
  }))
  // 验收：检查项（来自任务清单）+ 证据（会话记录摘取）+ 打回沉淀的标准
  app.get('/tasks/:id/review', async req => serial(async () => {
    return getReview(pool, req.userId, entityId((req.params as {id:string}).id))
  }))
  app.post('/tasks/:id/review', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    const item = await addReviewItem(pool, req.userId, id, taskText(object(req.body).title, '检查项', 500))
    return { item }
  }))
  app.patch('/tasks/:id/review/:itemId', async req => serial(async () => {
    const p = req.params as {id:string;itemId:string}
    const b = object(req.body)
    const status = b.status
    if (status !== 'pending' && status !== 'pass' && status !== 'fail') throw new TaskError('判定状态不合法')
    const note = b.note === undefined ? '' : taskText(b.note, '打回原因', 500, true)
    const item = await decideReviewItem(pool, req.userId, entityId(p.id), entityId(p.itemId), status, note)
    return { item }
  }))
  // 预摘要：验收摘要（进入待验收时后台生成）与失败上下文
  app.get('/tasks/:id/digest', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    await getTask(pool,req.userId,id)
    return getDigests(pool,req.userId,id)
  }))
  // 任务产物：跑完自动生成一份 Markdown 骨架，人可改、可重建、可删。path 是导出时建议的文件名
  app.get('/tasks/:id/artifact', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    const task = await getTask(pool,req.userId,id)
    // 老任务没赶上自动生成：打开时补一次，人改过的不会被覆盖
    const artifact = await getArtifact(pool,req.userId,id) ?? await buildArtifact(pool,req.userId,id)
    return { artifact, path: artifactPath(id, task.title) }
  }))
  app.patch('/tasks/:id/artifact', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    await getTask(pool,req.userId,id)
    const b = object(req.body ?? {})
    if (typeof b.md !== 'string') throw new TaskError('产物内容必须是文本')
    const artifact = await saveArtifact(pool,req.userId,id,b.md)
    broadcast(req.userId,{type:'task.artifact',taskId:id,artifact})
    return { artifact }
  }))
  // 重建：会用最新的会话材料覆盖骨架。人改过的要显式 force 才覆盖
  app.post('/tasks/:id/artifact/rebuild', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    const task = await getTask(pool,req.userId,id)
    const b = object(req.body ?? {})
    const artifact = await buildArtifact(pool,req.userId,id,{ force: b.force === true })
    if (!artifact) throw new TaskError('这个任务还没有可整理的材料', 409)
    broadcast(req.userId,{type:'task.artifact',taskId:id,artifact})
    return { artifact, path: artifactPath(id, task.title) }
  }))
  app.delete('/tasks/:id/artifact', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    await getTask(pool,req.userId,id)
    await deleteArtifact(pool,req.userId,id)
    return { ok: true }
  }))
  // ---------- 文件预览：文件在执行任务的电脑上，经 WS 向执行器要；由执行器校验必须落在 cwd 内 ----------
  // 读接口不进 serial：一次往返最长等 historyTimeoutMs，不能把全局队列占住。
  const previewFile = async (userId: number, machine: string | null, cwd: string | null, raw: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    const path = typeof raw === 'string' ? raw : ''
    if (!path.trim() || path.length > 1000 || path.includes('\0')) return reply.code(400).send({ error: '路径不合法' })
    if (!machine) return reply.code(409).send({ error: '找不到执行这个任务的电脑' })
    if (!executors.has(execKey(userId, machine))) return reply.code(409).send({ error: '电脑端不在线' })
    const res = await requestFile(userId, machine, cwd ?? '', path.trim())
    if (!res) return reply.code(504).send({ error: '电脑端没有及时响应' })
    if (res.error) return reply.code(res.error === '电脑端不在线' || res.error === '电脑端断开' ? 409 : res.error.includes('找不到') ? 404 : 400).send({ error: res.error })
    return { path: res.path ?? path, text: res.text ?? '', size: res.size ?? 0, truncated: !!res.truncated }
  }
  app.get('/tasks/:id/file', async (req, reply) => {
    const id = entityId((req.params as {id:string}).id)
    const task = await getTask(pool,req.userId,id)
    let machine = task.machine, cwd = task.cwd
    if (!machine || !cwd) {
      // 任务自身没配电脑 / 目录：取挂接会话里最近更新的那个
      const sessions = (await Promise.all(task.sessionIds.map(s => getSession(pool,req.userId,s)))).filter((s): s is Session => !!s)
      sessions.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt))
      if (sessions[0]) { machine = machine || sessions[0].machine; cwd = cwd || sessions[0].cwd }
    }
    return previewFile(req.userId, machine, cwd, (req.query as {path?: string}).path, reply)
  })
  app.get('/sessions/:id/file', async (req, reply) => {
    const session = await getSession(pool,req.userId,(req.params as {id:string}).id)
    if (!session) return reply.code(404).send({ error: '会话不存在' })
    return previewFile(req.userId, session.machine, session.cwd, (req.query as {path?: string}).path, reply)
  })
  // ---------- 任务附件：图片 / 文件独立存放，备注里只写 attachment:ID 引用 ----------
  // 列表只给元信息（图片的 data URL 按 id 单独取）：读接口不进 serial，否则一次列表会把
  // 全局队列占住，连执行端的事件上报都得排队等它。
  app.get('/tasks/:id/attachments', async req => {
    const id = entityId((req.params as {id:string}).id)
    await getTask(pool,req.userId,id)
    return { attachments: await listAttachments(pool,req.userId,id) }
  })
  // 收 base64：图片是 data URL，文件是裸 base64；body 上限按最大文件放宽。
  // 校验 + 解码在队列外做（16MB 的活），只有「数量上限 + INSERT」进队列。
  app.post('/tasks/:id/attachments', { bodyLimit: ATTACHMENT_BODY_LIMIT }, async req => {
    const id = entityId((req.params as {id:string}).id)
    const input = prepareAttachment(req.body)
    return { attachment: await serial(() => addAttachment(pool,req.userId,id,input)) }
  })
  app.get('/tasks/:id/attachments/:attachmentId', async req => {
    const p = req.params as {id:string;attachmentId:string}
    return attachmentData(pool,req.userId,entityId(p.id),entityId(p.attachmentId))
  })
  // 删除附件：顺手把备注里指向它的引用摘掉，免得留下坏图
  app.delete('/tasks/:id/attachments/:attachmentId', async req => serial(async () => {
    const p = req.params as {id:string;attachmentId:string}
    const id = entityId(p.id), attachmentId = entityId(p.attachmentId)
    const task = await getTask(pool,req.userId,id)
    await deleteAttachment(pool,req.userId,id,attachmentId)
    const next = stripRef(task.notes,attachmentId)
    const saved = next === task.notes ? task : await saveTask(pool,req.userId,{notes:next},id)
    if (saved !== task) pushTask(req.userId,saved)
    return { task: saved, attachments: await listAttachments(pool,req.userId,id) }
  }))
  // Thread 视图：任务 = 统一事件流（关联会话消息 + 执行记录 + 时间提醒 + 摘要）
  app.get('/threads/task/:id', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    await getTask(pool,req.userId,id)
    const q = req.query as { limit?: string }
    const limit = Math.min(Math.max(Number.parseInt(q.limit ?? '200', 10) || 200, 1), 200)
    return { events: await taskThread(pool,req.userId,id,limit) }
  }))
  // 手动计时：任务不依赖任何会话也能产生执行记录（日历里的基本单位）
  app.post('/tasks/:id/timer/start', async req => serial(async () => {
    const taskId = entityId((req.params as {id:string}).id)
    const task = await getTask(pool,req.userId,taskId)
    if (task.status === 'done') throw new TaskError('已完成的任务不能再开始计时')
    if (await activeTaskRun(pool,req.userId,taskId)) throw new TaskError('这个任务已经在执行中',409)
    const run = await createTaskRun(pool,req.userId,randomUUID(),taskId)
    pushRun(req.userId,run)
    const updated = await saveTask(pool,req.userId,{status:'doing'},taskId)
    pushTask(req.userId,updated)
    return {run,task:updated}
  }))
  app.post('/tasks/:id/timer/stop', async req => serial(async () => {
    const taskId = entityId((req.params as {id:string}).id)
    await getTask(pool,req.userId,taskId)
    const run = await activeTaskRun(pool,req.userId,taskId)
    if (!run) throw new TaskError('这个任务没有在执行',409)
    const stopped = await stopTaskRun(pool,req.userId,run.id)
    if (stopped) pushRun(req.userId,stopped)
    return {run:stopped,task:await getTask(pool,req.userId,taskId)}
  }))
  app.delete('/tasks/:id/sessions/:sessionId', async req => serial(async () => {
    const p = req.params as {id:string;sessionId:string}
    const task = await linkSession(pool,req.userId,entityId(p.id),p.sessionId,true)
    pushTask(req.userId,task); return {task}
  }))
  // 验收：review → done 的唯一入口（门禁：检查项全 pass、没有待处理审批）
  app.post('/tasks/:id/accept', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    const { task, delivery } = await acceptTask(pool,req.userId,id,'user')
    for (const r of await closeTaskRuns(pool,req.userId,id,'done')) pushRun(req.userId,r)
    const artifact = await buildArtifact(pool,req.userId,id)
    if (artifact) broadcast(req.userId,{type:'task.artifact',taskId:id,artifact})
    if (task.projectId !== null) await appendBrief(pool,req.userId,task.projectId,`「${task.title}」已完成`,id)
    pushTask(req.userId,task); return {task,delivery}
  }))
  // 任务的授权范围快照 + 决策统计（observe 下「本来会自动放行 N 条、会问 M 次」）
  app.get('/tasks/:id/mandate', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    await getTask(pool,req.userId,id)
    return {
      mode: await getMandateMode(pool,req.userId),
      mandate: await getMandate(pool,req.userId,id),
      stats: await decisionStats(pool,req.userId,id),
      delivery: await getDelivery(pool,req.userId,id),
    }
  }))
  app.get('/mandate/settings', async req => ({ mode: await getMandateMode(pool,req.userId) }))
  app.put('/mandate/settings', async req => serial(async () => ({ mode: await setMandateMode(pool,req.userId,object(req.body ?? {}).mode) })))
  app.post('/tasks/:id/start', async req => serial(async () =>
    startTaskDispatch(req.userId, entityId((req.params as {id:string}).id), object(req.body ?? {}))))
  app.delete('/tasks/:id/queue', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    await getTask(pool,req.userId,id)
    await dequeueDispatch(pool,req.userId,id)
    const task = await getTask(pool,req.userId,id)
    pushTask(req.userId,task); return {task}
  }))
  // ---------- 处理意见：会话跑完 → 攒一件事 → 人确认才建任务 ----------
  // 意见挂在会话上（会话可能还没挂任务），确认后才变成任务；生成与确认都不改会话本身。
  app.get('/proposals', async req => {
    const q = req.query as { sessionId?: string; limit?: string }
    const sessionId = typeof q.sessionId === 'string' && q.sessionId ? q.sessionId : undefined
    const limit = Math.min(Math.max(Number.parseInt(q.limit ?? '50', 10) || 50, 1), 200)
    return { proposals: await listProposals(pool, req.userId, { sessionId, limit }) }
  })
  // 细化：借电脑上已登录的 agent 把草稿重写一遍。和角色助手同一条通道，服务端仍然没有模型凭据。
  // 两种草稿共用这一条：会话攒出来的意见（有会话尾部可读）、人直接发的单（只有一句话和项目背景）。
  const startRefine = async (userId: number, proposal: Proposal, b: Record<string, unknown>) => {
    const isTicket = proposal.kind === 'ticket'
    const session = isTicket ? null : await getSession(pool, userId, proposal.sessionId).catch(() => null)
    const online = agentList(userId)
    // 在哪台机器上想：显式指定 > 人发单时选的 > 原会话那台 > 唯一在线的那台
    const wanted = typeof b.machine === 'string' && b.machine.trim() ? b.machine.trim() : proposal.machine || session?.machine || ''
    const machine = taskText(wanted || online[0] || '', '电脑名', 200)
    if (!executors.has(execKey(userId, machine))) throw new TaskError('那台电脑不在线，先在电脑上打开 AgentHub', 409)
    // 谁来判断：这一单归哪位项目经理管——本项目专属经理优先，其次是管所有项目的那位
    const role = await pickManagerFor(pool, userId, proposal.projectId)
    // 用谁的执行工具：优先用项目经理角色配的；没配就跟着原会话那台用同一个工具
    const agent = role?.agent === 'claude' || role?.agent === 'codex' || role?.agent === 'zcode' || role?.agent === 'codebuddy'
      ? role.agent
      : (session && (session.agent === 'claude' || session.agent === 'codex' || session.agent === 'zcode' || session.agent === 'codebuddy') ? session.agent : 'claude')
    const msgs = isTicket ? [] : await listMessages(pool, userId, proposal.sessionId, 8)
    const [task, roles, projects] = await Promise.all([
      proposal.taskId === null ? Promise.resolve(null) : getTask(pool, userId, proposal.taskId).catch(() => null),
      listRoles(pool, userId),
      listProjects(pool, userId),
    ])
    // 发单场景要多给一份项目背景（说明 + 近况）和发单人指定的地方：这些是它唯一能依靠的材料
    const project = projects.find(p => p.id === proposal.projectId) ?? null
    const dir = project ? await pickProjectDir(pool, userId, project.id, machine, online) : null
    const cwd = proposal.cwd || dir?.cwd || session?.cwd || ''
    const prompt = isTicket
      ? ticketMessage({
        title: proposal.title,
        notes: proposal.notes,
        project: project?.name ?? proposal.sessionProject,
        projectBrief: project?.brief ?? '',
        recent: await recentBrief(pool, userId, proposal.projectId),
        role: proposal.assignee.roleId === null ? null
          : { name: proposal.assignee.roleName, title: proposal.assignee.roleTitle, agent: proposal.assignee.agent },
        machine, cwd,
        roles: roles.map(r => ({ id: r.id, name: r.name, title: r.title, agent: r.agent ?? '' })),
        projects: projects.map(p => ({ id: p.id, name: p.name })),
      })
      : refineMessage({
        sessionTitle: proposal.sessionTitle,
        agent: proposal.sessionAgent,
        project: proposal.sessionProject,
        task: task ? { title: task.title, notes: task.notes, todo: task.checklist.filter(i => !i.done).map(i => i.text) } : null,
        tail: msgs.filter(m => m.role === 'user' || m.role === 'assistant').slice(-6).map(m => ({ role: m.role, text: m.text })),
        evidence: proposal.evidence,
        draft: {
          title: proposal.title, notes: proposal.notes, checklist: proposal.checklist,
          constraints: proposal.constraints,
          delivery: proposal.delivery,
          // 现在的执行人一并给项目经理看：它可以选择沿用，也可以换人
          assignee: [proposal.assignee.roleName, proposal.assignee.agent, proposal.assignee.machine].filter(Boolean).join(' · '),
        },
        roles: roles.map(r => ({ id: r.id, name: r.name, title: r.title, agent: r.agent ?? '' })),
        projects: projects.map(p => ({ id: p.id, name: p.name })),
      })
    // 项目经理自己的上下文就是它做判断的准则，拼在首条消息前面（与派活时的系统提示同源）
    const brief = role?.context ? `${role.context}\n\n${prompt}` : prompt
    // 第 9 参是「这次 run 用谁的身份」：漏了它，细化就会用执行工具自己的默认模型，
    // 项目经理角色配的模型等于没配。上下文已经在 brief 里，这里不再重复注入 instructions。
    const res = await startSession(
      userId, { agent, machine, cwd },
      `${PROPOSAL_TITLE}${proposal.title.slice(0, 40)}`, prompt, 'fresh', '', undefined, undefined,
      { model: roleModel(role), instructions: '' }, brief, 'internal',
    )
    await markRefineRun(pool, userId, proposal.id, res.runId)
    return res
  }
  app.post('/proposals/:id/refine', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    const proposal = await getProposal(pool, req.userId, id)
    if (proposal.status !== 'pending') throw new TaskError('这条意见已经处理过了', 409)
    const res = await startRefine(req.userId, proposal, object(req.body ?? {}))
    return { runId: res.runId }
  }))
  // 建议 → 任务单：会话跑完只留一行建议（类型 + 标题 + 执行人），人点了才走这里。
  // 先把完整草稿交出去，界面立刻能展开；同时让项目经理用模型重写一遍，回来会替换成更好的版本。
  // 电脑不在线也照样能继续——内容停在规则稿，把原因带回去让界面提示。
  app.post('/proposals/:id/draft', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    const proposal = await getProposal(pool, req.userId, id)
    if (proposal.status !== 'pending') throw new TaskError('这条建议已经处理过了', 409)
    // 发单本身就是任务单（只有一句话 + 项目背景，细化在发单时已经跑过）
    if (proposal.kind === 'ticket') throw new TaskError('发单本身就是任务单，不用再生成', 409)
    let next = await promoteToDraft(pool, req.userId, id)
    broadcast(req.userId, { type: 'proposal', proposal: next })
    let refineError = ''
    try {
      await startRefine(req.userId, next, {})
      // 带上 refineRunId 再推一次：界面据此显示「项目经理正在写完整任务单」
      next = await getProposal(pool, req.userId, id)
      broadcast(req.userId, { type: 'proposal', proposal: next })
    } catch (e) { refineError = e instanceof Error ? e.message : String(e) }
    return { proposal: next, refineError }
  }))
  // 发单：人写一句话，先落成一份待确认的任务单，再让项目经理用模型补成能开工的样子。
  // 不直接建任务——建了再改等于让人对着半成品做验收；这里坚持「预览 → 人确认 → 才派发」。
  app.post('/tickets', async req => serial(async () => {
    const b = object(req.body ?? {})
    const title = taskText(b.title, '工单标题', 200)
    if (b.projectId === undefined || b.projectId === null || b.projectId === '') throw new TaskError('先选一个项目')
    const projectId = entityId(b.projectId)
    const project = await findProject(pool, req.userId, projectId)
    if (!project) throw new TaskError('项目不存在', 404)
    const roleId = b.roleId === undefined || b.roleId === null || b.roleId === '' ? null : entityId(b.roleId)
    if (roleId !== null && !(await findRole(pool, req.userId, roleId))) throw new TaskError('角色不存在', 404)
    // 发单的前置条件：这个项目得有人管。没人管的单发出去也没人补、没人派
    const owner = await pickManagerFor(pool, req.userId, projectId)
    if (!owner) throw new TaskError('这个项目还没有项目经理：先到「设置 → 角色」把某个角色设为项目经理，再回来发单', 409)
    const proposal = await createTicket(pool, req.userId, {
      title,
      notes: typeof b.notes === 'string' ? b.notes.slice(0, 4000) : '',
      projectId,
      projectName: project.name,
      roleId,
      machine: typeof b.machine === 'string' ? b.machine.trim().slice(0, 200) : '',
      cwd: typeof b.cwd === 'string' ? b.cwd.trim().slice(0, 4000) : '',
    })
    broadcast(req.userId, { type: 'proposal', proposal })
    // 立刻让项目经理写一遍；电脑不在线或没配项目经理角色就把草稿留着，人可以在卡片上点重写
    let refineError = ''
    try { await startRefine(req.userId, proposal, {}) }
    catch (e) { refineError = e instanceof Error ? e.message : String(e) }
    return { proposal: await getProposal(pool, req.userId, proposal.id), refineError }
  }))
  // 确认：这张任务单已经是「谁做、在哪做、做什么」都齐了的，确认即落库。
  // 默认顺手派发（人点了确认就是要它开始）；dispatch:false 表示只建任务，留着以后自己派或交给项目经理。
  app.post('/proposals/:id/confirm', async req => serial(async () => {
    const id = entityId((req.params as {id:string}).id)
    const proposal = await getProposal(pool, req.userId, id)
    if (proposal.status !== 'pending') throw new TaskError('这条意见已经处理过了', 409)
    const b = object(req.body ?? {})
    const patch = proposalPatch(b)
    // 执行人优先取项目经理排好的（角色 + 项目目录），界面改了哪个字段就按界面的来。
    // 目录不在任务上钉死：派发时按项目目录与在线机器再挑一次，别把任务钉在离线的电脑上。
    // 去向：界面可以改，没改就按项目经理给的那条。写进任务里而不是只传给这次派发——
    // 「只建任务」之后由项目经理自动派发时，也得按同样的方式开场。
    const want: Delivery = b.delivery === 'fork' || b.delivery === 'fresh' ? b.delivery : proposal.delivery
    // 发单没有原会话可续：无论界面传什么都从零开跑，否则会把 ticket:xxx 当成 forkFrom
    const isTicket = proposal.kind === 'ticket'
    const delivery: Delivery = isTicket ? 'fresh' : want
    const body: Record<string, unknown> = {
      title: proposal.title,
      notes: proposal.notes,
      priority: proposal.priority,
      roleId: proposal.assignee.roleId,
      projectId: proposal.projectId,
      checklist: toChecklist(proposal.checklist),
      // 项目经理声明的执行边界跟着任务走：代批和派发都要用它
      constraints: proposal.constraints,
      startMode: delivery,
      forkFrom: delivery === 'fork' ? proposal.sessionId : null,
    }
    // 发单时人指定过的电脑/目录钉进任务：他写的就是他想要的，别在派发时又换一台
    if (isTicket) {
      if (proposal.machine) body.machine = proposal.machine
      if (proposal.cwd) body.cwd = proposal.cwd
      // 人已经确认过了，剩下的派发动作就归项目经理——和卡片上那句提示保持一致
      body.autoDispatch = true
    }
    // 清单传的是文本数组，转成任务的 {id,text,done}
    for (const [k, v] of Object.entries(patch)) {
      body[k] = k === 'checklist'
        ? toChecklist(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
        : v
    }
    const task = await createTaskWithDefaults(req.userId, body)
    // 确认任务单 = 签署 Mandate：范围从这一刻起冻结，之后不能再改
    await signMandate(pool, req.userId, task.id, task.constraints, 'user')
    // 发单没有会话可挂；会话攒出来的意见才需要把来源会话关联上
    const linked = isTicket ? task : await linkSession(pool, req.userId, task.id, proposal.sessionId)
    await markProposal(pool, req.userId, id, 'accepted', task.id)
    pushTask(req.userId, linked)
    // 派发失败不影响任务已建好这件事，把原因带回去让界面提示
    let dispatched: { queued: boolean; delivery?: { mode: Delivery; reason: string } } | null = null
    let dispatchError = ''
    if (b.dispatch !== false) {
      try { dispatched = await startTaskDispatch(req.userId, linked.id, {}) }
      catch (e) { dispatchError = e instanceof Error ? e.message : String(e) }
    }
    return { task: await getTask(pool, req.userId, linked.id), proposal: await getProposal(pool, req.userId, id), dispatched, dispatchError }
  }))
  app.post('/proposals/:id/discard', async req => serial(async () => {
    const proposal = await markProposal(pool, req.userId, entityId((req.params as {id:string}).id), 'discarded')
    // 忽略也要广播：别的窗口 / 手机上这张单还挂着「待确认」，会话底部的入口和标签上的计数得跟着收掉
    broadcast(req.userId, { type: 'proposal', proposal })
    return { proposal }
  }))
  // 撤回忽略：把丢掉的那张单放回待确认。已确认的撤不回来——任务已经建好，撤回来只会重复
  app.post('/proposals/:id/restore', async req => serial(async () => {
    const proposal = await restoreProposal(pool, req.userId, entityId((req.params as {id:string}).id))
    broadcast(req.userId, { type: 'proposal', proposal })
    return { proposal }
  }))

  // ---------- 项目经理：谁当经理由角色上的标记决定，可以有多位、各管一摊 ----------
  app.get('/dispatch/manager', async req => serial(async () => {
    const manager = await getManager(pool, req.userId)
    const [roles, managers, running, recent] = await Promise.all([
      listRoles(pool, req.userId),
      listManagers(pool, req.userId),
      runningCount(pool, req.userId),
      recentAutoCount(pool, req.userId),
    ])
    return { manager, roles, managers, running, recent, quota: quota(manager, running, recent) }
  }))
  app.patch('/dispatch/manager', async req => serial(async () => {
    const manager = await saveManager(pool, req.userId, req.body)
    const [running, recent, roles, managers] = await Promise.all([
      runningCount(pool, req.userId), recentAutoCount(pool, req.userId),
      listRoles(pool, req.userId), listManagers(pool, req.userId),
    ])
    return { manager, roles, managers, running, recent, quota: quota(manager, running, recent) }
  }))

  // 派活看板：排队中 / 在跑 / 卡住（进行中无运行）的任务聚到一张板上
  app.get('/dispatch/board', async req => serial(async () =>
    dispatchBoard(pool, req.userId, agentList(req.userId), await getMandateMode(pool, req.userId))))

  app.post('/sessions/ack-all', async req => {
    const list = await ackAll(pool, req.userId)
    for (const s of list) pushSession(req.userId, s, false)
    return { acked: list.length }
  })

  app.post('/sessions/:id/ack', async (req, reply) => {
    const s = await ackSession(pool, req.userId, (req.params as { id: string }).id)
    if (!s) return reply.code(404).send({ error: '会话不存在' })
    pushSession(req.userId, s, false)
    return { ok: true }
  })

  app.delete('/sessions/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id
    if (!(await removeSession(pool, req.userId, id))) return reply.code(404).send({ error: '会话不存在' })
    broadcast(req.userId, { type: 'removed', id })
    return { ok: true }
  })

  // ---------- 远程控制 ----------

  app.get('/control/status', async req => ({ agents: agentList(req.userId) }))

  app.get('/sessions/:id/messages', async (req, reply) => {
    const id = (req.params as { id: string }).id
    const q = req.query as { limit?: string; img?: string }
    const limit = Math.min(Math.max(Number.parseInt(q.limit ?? '100', 10) || 100, 1), 200)
    // 会话不属于当前账号一律 404（不泄露别人的数据是否存在）
    if (!(await getSession(pool, req.userId, id))) return reply.code(404).send({ error: '会话不存在' })
    const [messages, approvals, run] = await Promise.all([listMessages(pool, req.userId, id, limit), pendingApprovals(pool, req.userId, id), latestRun(pool, req.userId, id)])
    // 正在跑的话把最近一次「正在做什么」一起带上（内存态，没赶上就没有）
    const activity = run && (run.status === 'running' || run.status === 'queued') ? liveActivity.get(run.id) ?? null : null
    // 新客户端带 img=refs：内联 base64 大图换成按需 URL，列表响应不再背几 MB 的图（弱网下会话要等十几秒才出）
    return { messages: q.img === 'refs' ? stripInlineImages(id, messages) : messages, approvals, run, activity }
  })

  /** 消息里的内联 base64 图换成按需路径；?v= 带内容指纹，指纹不变前端缓存就命中
   *  （历史整表重插后消息 id 会变，路径跟着变，但指纹不变——别把 id 当缓存键） */
  function stripInlineImages(sessionId: string, messages: Message[]): Message[] {
    return messages.map(m => {
      if (!Array.isArray(m.images)) return m
      let changed = false
      const images = m.images.map((src, k) => {
        if (typeof src !== 'string' || !src.startsWith('data:image/')) return src
        changed = true
        return `/sessions/${encodeURIComponent(sessionId)}/messages/${m.id}/images/${k}?v=${imageFingerprint(src)}`
      })
      return changed ? { ...m, images } : m
    })
  }

  /** 图片内容指纹：4MB 的串全扫太浪费，按长度 + 采样 djb2（头尾必采）足够区分内容变化 */
  function imageFingerprint(dataUrl: string): string {
    let h = dataUrl.length >>> 0
    const step = Math.max(1, Math.floor(dataUrl.length / 512))
    for (let i = 0; i < dataUrl.length; i += step) h = Math.imul(h ^ dataUrl.charCodeAt(i), 16777619) >>> 0
    h = Math.imul(h ^ dataUrl.charCodeAt(dataUrl.length - 1), 16777619) >>> 0
    return `${dataUrl.length.toString(36)}${h.toString(36)}`
  }

  // 按需拉消息大图：列表响应里只有引用路径，图正文在这单独取（带 Cache-Control，重复打开不重新下载）
  app.get('/sessions/:id/messages/:mid/images/:k', async (req, reply) => {
    const { id, mid, k } = req.params as { id: string; mid: string; k: string }
    const msgId = Number.parseInt(mid, 10)
    const index = Number.parseInt(k, 10)
    if (!Number.isInteger(msgId) || msgId <= 0 || !Number.isInteger(index) || index < 0) return reply.code(404).send({ error: '图片不存在' })
    const dataUrl = await getMessageImage(pool, req.userId, id, msgId, index)
    const m = dataUrl ? /^data:([^;,]+);base64,([\s\S]*)$/.exec(dataUrl) : null
    if (!m) return reply.code(404).send({ error: '图片不存在' })
    reply.header('Content-Type', m[1]).header('Cache-Control', 'private, max-age=86400')
    return reply.send(Buffer.from(m[2], 'base64'))
  })

  app.post('/sessions/:id/messages', { bodyLimit: MESSAGE_BODY_LIMIT }, async (req, reply) => {
    const userId = req.userId
    const id = (req.params as { id: string }).id
    const body = req.body as { text?: unknown; images?: unknown } | null
    const images = cleanUserImages(body?.images)
    if (!Array.isArray(images)) return reply.code(400).send({ error: images.error })
    const rawText = typeof body?.text === 'string' ? body.text.replaceAll('\0', '') : ''
    // 只发图不写字也算合法消息
    if (!rawText.trim() && !images.length) return reply.code(400).send({ error: 'text 必须是 1–8000 字符' })
    if (rawText.length > 8000) return reply.code(400).send({ error: 'text 必须是 1–8000 字符' })
    const clean = rawText
    // 检查与建 run 放在同一个串行段里，避免同一会话同时建出两个 run
    const res = await serial(async () => {
      const session = await getSession(pool, userId, id)
      if (!session) return { code: 404, error: '会话不存在' } as const
      if (session.agent === 'doubao') return { code: 409, error: '豆包仅支持状态监听，请在豆包客户端中继续对话' } as const
      if (!executors.has(execKey(userId, session.machine))) return { code: 409, error: '电脑端不在线' } as const
      if (await activeRun(pool, userId, id)) return { code: 409, error: '这个会话正在运行' } as const
      if (session.agent === 'codex' && session.state === 'running' && !stuckRunning(session)) return { code: 409, error: 'Codex 会话正在 Desktop 里运行' } as const
      const prev = await lastRunModel(pool, userId, id)
      const run = await createRun(pool, userId, randomUUID(), id, session.machine, null, prev)
      const message = await insertMessage(pool, userId, id, run.id, 'user', clean, {}, images.length ? images : null)
      return { code: 200, run, message, session, prev } as const
    })
    if (res.code !== 200) return reply.code(res.code).send({ error: (res as { error: string }).error })
    const { run, message, session, prev } = res as Extract<typeof res, { code: 200 }>
    pushRun(userId, run)
    pushMessage(userId, message)
    // 后续消息只是上下文，不是授权：这条会话挂着签过 Mandate 的任务，就原样带上那份冻结快照，
    // 消息正文怎么写（「可以 push 了」「联网装吧」）都不读、不改范围。要换范围只能新开任务。
    const scoped = await mandateOfSession(userId, id)
    const mandate = scoped ? await mandateField(userId, session.machine, scoped.task.id) : {}
    const sent = sendExecutor(userId, session.machine, {
      type: 'run.start',
      runId: run.id,
      sessionId: id,
      agent: session.agent,
      sessionKey: id.slice(id.indexOf(':') + 1),
      cwd: session.cwd,
      text: clean,
      ...(images.length ? { images } : {}),
      mode: 'resume',
      ...(prev.model ? { model: prev.model } : {}),
      ...mandate,
    })
    if (!sent) {
      const failed = await setRunStatus(pool, userId, run.id, 'failed', '电脑端不在线')
      if (failed) pushRun(userId, failed)
      return reply.code(409).send({ error: '电脑端不在线' })
    }
    return { runId: run.id }
  })

  app.patch('/sessions/:id/messages/:messageId/feedback',async(req,reply)=>{
    const {id,messageId} = req.params as {id:string;messageId:string}
    const n=Number(messageId), rating=(req.body as {rating?:unknown}|null)?.rating
    if(!Number.isSafeInteger(n) || n<=0 || !['up','down',null].includes(rating as never)) return reply.code(400).send({error:'评价参数不正确'})
    return serial(async()=>{
      const message=await getMessage(pool,req.userId,id,n)
      if(!message) return reply.code(404).send({error:'回复不存在，请刷新记录'})
      if(message.role!=='assistant' || !message.sourceId) return reply.code(409).send({error:'请先刷新记录，再评价这条回复'})
      await rateMessage(pool,req.userId,id,message.sourceId,rating as 'up'|'down'|null)
      const updated={...message,rating:rating as 'up'|'down'|null}
      pushMessage(req.userId,updated)
      return {message:updated}
    })
  })

  // 基于已有会话新开：fork = 带上下文分叉，fresh = 同目录从零开始
  app.post('/sessions/:id/spawn', async (req, reply) => {
    const userId = req.userId
    const id = (req.params as { id: string }).id
    const body = req.body as { mode?: unknown; text?: unknown; messageId?:unknown } | null
    const mode = body?.mode
    const messageId=body?.messageId
    if(messageId!==undefined && (mode!=='fork' || typeof messageId!=='number' || !Number.isSafeInteger(messageId) || messageId<=0)) return reply.code(400).send({error:'messageId 必须是分支回复的有效编号'})
    const text = body?.text
    if (mode !== 'fork' && mode !== 'fresh') return reply.code(400).send({ error: "mode 必须是 'fork' 或 'fresh'" })
    if (typeof text !== 'string' || text.trim().length < 1 || text.length > 8000) return reply.code(400).send({ error: 'text 必须是 1–8000 字符' })
    const clean = text.replaceAll('\0', '')
    const res = await serial(async () => {
      const session = await getSession(pool, userId, id)
      if (!session) return { code: 404, error: '会话不存在' } as const
      let point:string|undefined
      if (session.agent === 'doubao') return { code: 409, error: '豆包仅支持状态监听，暂不支持新开或分支会话' } as const
      // WorkBuddy 的 CLI 不支持 --resume-session-at：分叉退化为从末尾分，这里直接拒绝指定回复分支
      if (session.agent === 'workbuddy' && mode === 'fork') return { code: 409, error: 'WorkBuddy 暂不支持按回复分叉：可以从末尾分叉或直接续聊' } as const
      if (session.agent === 'zcode' && mode === 'fork') return { code: 409, error: 'ZCode 暂不支持按回复分叉：可以同目录新开，或直接在会话里继续聊' } as const
      if(messageId!==undefined) {
        const message=await getMessage(pool,userId,id,messageId as number)
        if(!message) return {code:404,error:'回复不存在，请刷新记录'} as const
        if(message.role!=='assistant' || !message.branchPoint) return {code:409,error:'该回复尚无可确认的分支节点，请刷新记录或等待回复完成'} as const
        if((session.state==='running' && !stuckRunning(session)) || await activeRun(pool,userId,id)) return {code:409,error:'请等待当前会话运行结束后再分支'} as const
        point=message.branchPoint
        if(executors.get(execKey(userId,session.machine))?.replyBranch!==true) return {code:409,error:'电脑端尚不支持指定回复分支，请更新电脑端'} as const
      }
      if (!executors.has(execKey(userId, session.machine))) return { code: 409, error: '电脑端不在线' } as const
      return { code: 200, result: await startSession(userId,session,clean.replace(/\s+/g,' ').trim().slice(0,80),clean,mode,id.slice(id.indexOf(':')+1),undefined,point) } as const
    })
    if (res.code !== 200) return reply.code(res.code).send({ error: (res as { error: string }).error })
    return (res as Extract<typeof res, {code:200}>).result
  })

  app.post('/runs/:id/stop', async (req, reply) => {
    const run = await getRun(pool, req.userId, (req.params as { id: string }).id)
    if (!run) return reply.code(404).send({ error: 'run 不存在' })
    if (TERMINAL.includes(run.status)) return reply.code(409).send({ error: '这个运行已经结束' })
    if (!sendExecutor(req.userId, run.machine, { type: 'run.stop', runId: run.id })) return reply.code(409).send({ error: '电脑端不在线' })
    return { ok: true }
  })

  // 日历：一段时间内的执行记录（默认最近 7 天）
  app.get('/runs', async (req, reply) => {
    const q = req.query as { from?: string; to?: string }
    const from = q.from ? new Date(q.from) : new Date(Date.now() - 7 * 86_400_000)
    const to = q.to ? new Date(q.to) : new Date()
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) return reply.code(400).send({ error: 'from/to 时间格式不合法' })
    return { executions: await listExecutions(pool, req.userId, from, to) }
  })

  app.get('/activity', async (req, reply) => {
    const q = req.query as { from?: string; to?: string }
    const from = q.from ? new Date(q.from) : new Date(Date.now() - 7 * 86_400_000)
    const to = q.to ? new Date(q.to) : new Date()
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) return reply.code(400).send({ error: 'from/to 时间格式不合法' })
    return { activity: await listActivity(pool, req.userId, from, to) }
  })

  // 统计：读接口，不进 serial()。查询前对当前用户做一次节流刷新，界面数据准实时
  app.get('/stats', async (req, reply) => {
    const userId = req.userId
    const tz = await resolveStatsTz(pool, m => app.log.warn(m))
    const last = statsRefreshed.get(userId) ?? 0
    if (Date.now() - last >= statsRefreshMs) {
      statsRefreshed.set(userId, Date.now())
      await rollupStats(pool, { userId, tz }).catch(e => req.log.error(e, '统计刷新失败'))
    }
    try {
      return await queryStats(pool, userId, req.query as Record<string, string | undefined>, tz)
    } catch (e) {
      if (e instanceof StatsParamError) return reply.code(400).send({ error: e.message })
      throw e
    }
  })

  app.post('/approvals/:id', async (req, reply) => {
    const userId = req.userId
    const id = (req.params as { id: string }).id
    const body = (req.body ?? {}) as { decision?: unknown; answers?: unknown }
    const decision = body.decision
    if (decision !== 'allow' && decision !== 'deny') return reply.code(400).send({ error: "decision 必须是 'allow' 或 'deny'" })
    const cur = await getApproval(pool, userId, id)
    if (!cur) return reply.code(404).send({ error: '授权请求不存在' })
    if (cur.status !== 'pending') return reply.code(409).send({ error: '这个授权请求已经处理过了' })
    // Claude 终端会话的 hook 审批：没有 run，机器取自会话；结果用 hook.approval.decide 回给电脑端
    if (cur.runId.startsWith('hook:')) {
      const machine = (await getSession(pool, userId, cur.sessionId))?.machine
      if (!machine || !executors.has(execKey(userId, machine))) return reply.code(409).send({ error: '电脑端不在线' })
      if (decision === 'allow' && !cur.canAllow) return reply.code(403).send({ error: '这条审批只能拒绝，要远程允许请在电脑端设置里打开' })
      const done = await decideApproval(pool, userId, id, decision === 'allow' ? 'allowed' : 'denied', 'user')
      if (!done) return reply.code(409).send({ error: '这个授权请求已经处理过了' })
      const message = await insertMessage(pool, userId, done.sessionId, null, 'approval', `${decision === 'allow' ? '已允许' : '已拒绝'}：${done.tool} ${done.detail}`)
      await pushApproval(userId, done, false)
      pushMessage(userId, message)
      if (!sendExecutor(userId, machine, { type: 'hook.approval.decide', approvalId: id, decision })) {
        // 刚好断线：电脑端 hook 已经放弃，终端会弹原生确认框，别让客户端以为生效了
        return reply.code(409).send({ error: '电脑端不在线，请在终端里处理' })
      }
      return { ok: true }
    }
    const run = await getRun(pool, userId, cur.runId)
    if (!run || !executors.has(execKey(userId, run.machine))) return reply.code(409).send({ error: '电脑端不在线' })
    // Codex 提问：allow 需要带答案 {"问题id": ["选项"]}；deny = 跳过
    let answers: Record<string, string[]> | null = null
    if (cur.tool === 'userInput') {
      if (decision === 'allow') {
        const raw = body.answers
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return reply.code(400).send({ error: 'answers 必须是 {"问题id": ["选项"]} 形式的对象' })
        const entries = Object.entries(raw as Record<string, unknown>).slice(0, 10)
        if (entries.some(([k, v]) => !k || !Array.isArray(v) || v.some(x => typeof x !== 'string'))) {
          return reply.code(400).send({ error: 'answers 必须是 {"问题id": ["选项"]} 形式的对象' })
        }
        answers = Object.fromEntries(entries.map(([k, v]) => [k, (v as unknown[]).map(x => cleanText(String(x), 500)).slice(0, 10)]))
      }
    }
    const done = await decideApproval(pool, userId, id, decision === 'allow' ? 'allowed' : 'denied', 'user')
    if (!done) return reply.code(409).send({ error: '这个授权请求已经处理过了' })
    const qs = done.tool === 'userInput' ? userInputQuestions(done.detail) : null
    const message = await insertMessage(
      pool,
      userId,
      done.sessionId,
      done.runId,
      'approval',
      qs
        ? decision === 'allow' && answers
          ? `已回答：${qs.map(q => {
              const picked = answers[q.id] ?? []
              return `${q.question} → ${picked.length ? picked.join('、') : '（未选择）'}`
            }).join('；').slice(0, 900)}`
          : `已跳过 Codex 提问：${qs.map(q => q.question).join(' / ').slice(0, 300)}`
        : `${decision === 'allow' ? '已允许' : '已拒绝'}：${done.tool} ${done.detail}`,
    )
    await pushApproval(userId, done, false)
    pushMessage(userId, message)
    sendExecutor(userId, run.machine, { type: 'approval.decide', approvalId: id, decision, ...(answers ? { answers } : {}) })
    return { ok: true }
  })

  app.post('/sessions/:id/history', async (req, reply) => {
    const userId = req.userId
    const id = (req.params as { id: string }).id
    const session = await getSession(pool, userId, id)
    if (!session) return reply.code(404).send({ error: '会话不存在' })
    if (session.agent === 'doubao') return reply.code(409).send({ error: '豆包暂不支持读取完整对话记录' })
    // WorkBuddy 只是不能发消息 / 新开 / 分支，正文在本地 transcript 里（`~\.workbuddy\projects\…\<sessionId>.jsonl`），
    // 读历史和 Claude / Codex 走同一条 history.request 链路。别在这里拦，否则详情页永远停在空状态。
    // 角色助手的会话不同步原生历史：快照会整段替换消息、重排 id，而草稿按消息 id 挂着，
    // 一同步草稿卡就全变成孤儿；这条会话本来也只在助手面板里看，我们的记录就是全文。
    if (await isAssistantSession(pool, userId, id)) return { messages: await listMessages(pool, userId, id, 100) }
    if (!executors.has(execKey(userId, session.machine))) return reply.code(409).send({ error: '电脑端不在线' })
    const result = await syncNativeHistory(userId, session)
    if ('error' in result) return reply.code(result.code).send({ error: result.error })
    return { messages: result.messages }
  })

  // ---------- WebSocket：viewer 和执行器（role=agent） ----------

  async function onExecutorMessage(userId: number, machine: string, raw: unknown) {
    if (!raw || typeof raw !== 'object') return
    const m = raw as Record<string, unknown>
    const str = (v: unknown) => (typeof v === 'string' ? v : '')
    switch (m.type) {
      case 'run.status': {
        const status = str(m.status)
        if (!['running', 'done', 'failed', 'stopped'].includes(status)) return
        const run = await getRun(pool, userId, str(m.runId))
        if (!run || run.machine !== machine || TERMINAL.includes(run.status)) return
        const updated = await setRunStatus(pool, userId, run.id, status as Run['status'], str(m.error))
        if (!updated) return
        pushRun(userId, updated)
        if (updated.sessionId && !isPendingId(updated.sessionId) && (status === 'done' || status === 'running')) await syncTask(userId,updated.sessionId,status)
        // 预摘要：run 失败时预收集错误上下文挂到任务上（关联任务或会话所属任务）
        if (status === 'failed') {
          const ids = updated.taskId ? [Number(updated.taskId)]
            : updated.sessionId ? (await tasksForSession(pool,userId,updated.sessionId)).map(t => t.id) : []
          for (const id of ids) {
            const digest = await buildFailureDigest(pool,userId,id,{ id:updated.id, sessionId:updated.sessionId, error:updated.error })
            if (digest) broadcast(userId,{type:'task.digest',taskId:id,kind:'failure',digest})
          }
        }
        if (updated.sessionId && (status === 'failed' || status === 'stopped')) await abortPending(userId, updated.sessionId, str(m.error) || (status === 'stopped' ? '已停止' : '启动失败'))
        if (TERMINAL.includes(status)) {
          liveActivity.delete(run.id)
          for (const a of await expireApprovalsOfRuns(pool, userId, [run.id])) await pushApproval(userId, a, false)
        }
        return
      }
      case 'run.session': {
        const key = str(m.sessionKey)
        if (!SESSION_KEY_RE.test(key)) return
        const run = await getRun(pool, userId, str(m.runId))
        if (!run || run.machine !== machine || !run.sessionId || !isPendingId(run.sessionId)) return
        const from = run.sessionId
        const to = `${from.slice(0, from.indexOf(':'))}:${key}`
        const session = await renamePendingSession(pool, userId, from, to)
        if (!session) return
        broadcast(userId, { type: 'removed', id: from })
        pushSession(userId, session, false)
        broadcast(userId, { type: 'session.renamed', from, to })
        const latest = await getRun(pool, userId, run.id)
        if (latest) pushRun(userId, latest)
        for (const task of await tasksForSession(pool,userId,to)) pushTask(userId,task)
        await syncTask(userId,to,latest?.status === 'done' ? 'done' : session.state)
        return
      }
      case 'run.message': {
        const role = str(m.role)
        if (!MESSAGE_ROLES.includes(role as never) || role === 'user' || role === 'approval') return
        const run = await getRun(pool, userId, str(m.runId))
        if (!run || run.machine !== machine || !run.sessionId) return
        // Codex 生成/展示的图片：执行器已转成 data URL；最多 4 张、单张 ≤ 9MB
        const rawImages = Array.isArray(m.images) ? m.images : []
        const images = rawImages
          .filter((u): u is string => typeof u === 'string' && u.startsWith('data:image/') && u.length <= 9_000_000)
          .slice(0, 4)
        const saved = await insertMessage(pool, userId, run.sessionId, run.id, role as Message['role'], str(m.text), {sourceId:nativeKey(m.sourceId) ?? undefined,branchPoint:role==='assistant' ? nativeKey(m.branchPoint) ?? undefined : undefined}, images.length ? images : null)
        pushMessage(userId, saved)
        // 角色助手：这条回复如果是 agent 交的 JSON 草稿，就地解析入库，界面轮询即可看到卡片
        if (role === 'assistant') {
          const draft = await recordReply(pool, userId, run.id, saved.id, saved.text).catch(() => null)
          if (draft) broadcast(userId, { type: 'assistant.draft', draft })
          // 处理意见细化：这条回复属于某条待细化的意见就就地更新（明确 skip 的意见会被关掉）
          const refined = await recordRefine(pool, userId, run.id, saved.text).catch(() => null)
          if (refined) {
            broadcast(userId, { type: 'proposal', proposal: refined.proposal })
            if (refined.action === 'skipped') broadcast(userId, { type: 'proposal.skipped', proposal: refined.proposal })
          }
        }
        return
      }
      case 'run.activity': {
        const run = await getRun(pool, userId, str(m.runId))
        if (!run || run.machine !== machine || !run.sessionId) return
        const kind = str(m.kind)
        if (!['thinking', 'tool', 'text', 'idle'].includes(kind)) return
        const at = new Date().toISOString()
        const text = kind === 'idle' ? '' : cleanText(str(m.text), 300)
        // 只是「现在在做什么」，不落库：run 结束后就不再需要了
        if (kind === 'idle') liveActivity.delete(run.id)
        else liveActivity.set(run.id, { runId: run.id, sessionId: run.sessionId, kind: kind as LiveActivity['kind'], text, at })
        // 顺手清掉十分钟前的旧条目，避免长跑实例里无限增长
        const cutoff = Date.now() - 10 * 60_000
        for (const [id, a] of liveActivity) if (Date.parse(a.at) < cutoff) liveActivity.delete(id)
        broadcast(userId, { type: 'activity', activity: { runId: run.id, sessionId: run.sessionId, kind, text, at } })
        return
      }
      case 'run.usage': {
        const run = await getRun(pool, userId, str(m.runId))
        if (!run || run.machine !== machine) return
        const usageRaw = (m.usage && typeof m.usage === 'object' ? m.usage : null) as Record<string, unknown> | null
        const usage = cleanUsage(usageRaw)
        if (usage) {
          const updated = await setRunUsage(pool, userId, run.id, usage)
          if (updated) pushRun(userId, updated)
        }
        // 执行端报上来的实测模型（在 usage 对象里）：run 还没记过模型才填，不覆盖角色配的
        const actualModel = typeof usageRaw?.model === 'string' ? usageRaw.model.trim().slice(0, 200) : ''
        if (actualModel && !run.model) {
          const withModel = await setRunModelIfEmpty(pool, userId, run.id, actualModel)
          if (withModel) pushRun(userId, withModel)
        }
        return
      }
      case 'run.approval': {
        const run = await getRun(pool, userId, str(m.runId))
        if (!run || run.machine !== machine || !run.sessionId || TERMINAL.includes(run.status)) return
        const tool = cleanText(str(m.tool), 100) || 'tool'
        // Mandate：observe 只留痕、不改流程；auto 且执行器认 mandate-v1 时，范围内直接放行（不建审批行、
        // 不插消息、不广播、不通知），范围外 / danger / unknown 照旧交人。mode=off 或任务没签署过 = 与旧版一致。
        let scoped: { mandate: Mandate; taskId: number; verdict: ReturnType<typeof judgeByMandate>; auto: boolean } | null = null
        const mode = await getMandateMode(pool, userId)
        if (mode !== 'off') {
          const ctx = await mandateOfSession(userId, run.sessionId)
          if (ctx) {
            const cwd = (await getSession(pool, userId, run.sessionId))?.cwd ?? ''
            const verdict = judgeByMandate(ctx.mandate.scope, { tool, detail: str(m.detail), cwd })
            const auto = mode === 'auto' && !!executors.get(execKey(userId, machine))?.mandateV1
            scoped = { mandate: ctx.mandate, taskId: ctx.task.id, verdict, auto }
            if (auto && verdict.action === 'allow') {
              if ((await recentAutoAllowCount(pool, userId, ctx.task.id)) < AUTO_ALLOW_PER_TASK_HOUR) {
                const approvalId = randomUUID()
                await recordDecision(pool, userId, { taskId: ctx.task.id, mandateId: ctx.mandate.id, approvalId, wouldAllow: true, inScope: true, rule: verdict.rule, tier: verdict.tier, mode: 'auto' })
                // 没有审批行：只给执行器一个 id 让它继续
                sendExecutor(userId, machine, { type: 'approval.created', localId: m.localId, approvalId })
                sendExecutor(userId, machine, { type: 'approval.decide', approvalId, decision: 'allow' })
                return
              }
              // 一小时内放行太多：说明 agent 在跑飞，后面的全交给人
              scoped.verdict = { action: 'escalate', tier: 'gray', rule: 'quota', reason: `这个任务一小时内自动放行已满 ${AUTO_ALLOW_PER_TASK_HOUR} 次，可能在跑飞` }
            }
          }
        }
        const approval = await createApproval(pool, userId, randomUUID(), run.id, run.sessionId, tool, str(m.detail))
        // Codex 提问（request_user_input）：detail 是 questions 的 JSON，消息里给人看问题文本
        const message = await insertMessage(pool, userId, run.sessionId, run.id, 'approval', approvalHeading(approval.tool, approval.detail))
        pushMessage(userId, message)
        // 先告诉执行器这个审批拿到了 id，再发裁决；顺序反了执行器只能走迟到分支
        sendExecutor(userId, machine, { type: 'approval.created', localId: m.localId, approvalId: approval.id })
        if (scoped) {
          const v = scoped.verdict
          await recordDecision(pool, userId, {
            taskId: scoped.taskId, mandateId: scoped.mandate.id, approvalId: approval.id,
            wouldAllow: v.action === 'allow', inScope: v.action === 'allow', rule: v.rule, tier: v.tier, mode: scoped.auto ? 'auto' : 'observe',
          })
          if (scoped.auto) {
            // auto：范围外（含 danger / unknown / 限额）一律交人，不走项目经理代批
            await tagApproval(pool, userId, approval.id, scoped.mandate.id, v.action === 'allow')
            const noted = await annotateApproval(pool, userId, approval.id, v.rule, v.reason, v.tier)
            await pushApproval(userId, noted ?? approval, true)
            return
          }
        }
        // 项目经理先看：能自己放行就直接让 agent 继续，判不了才弹给人
        await refereeHandle(userId, approval, machine)
        return
      }
      case 'hook.approval': {
        // Claude 终端会话的权限确认：会话必须已由 hook 事件登记过、且属于这台电脑；一律交人，不走项目经理 / mandate
        const sessionId = 'claude:' + str(m.sessionKey)
        const session = str(m.sessionKey) ? await getSession(pool, userId, sessionId) : null
        if (!session || session.machine !== machine) {
          sendExecutor(userId, machine, { type: 'hook.approval.created', localId: m.localId, approvalId: '' })
          return
        }
        const tool = cleanText(str(m.tool), 100) || 'tool'
        const approval = await createApproval(pool, userId, randomUUID(), `hook:${sessionId}`, sessionId, tool, str(m.detail), m.canAllow === true)
        const message = await insertMessage(pool, userId, sessionId, null, 'approval', approvalHeading(approval.tool, approval.detail))
        pushMessage(userId, message)
        sendExecutor(userId, machine, { type: 'hook.approval.created', localId: m.localId, approvalId: approval.id })
        await pushApproval(userId, approval, true)
        return
      }
      case 'hook.approval.expired': {
        const cur = await getApproval(pool, userId, str(m.approvalId))
        if (!cur || !cur.runId.startsWith('hook:')) return
        const session = await getSession(pool, userId, cur.sessionId)
        if (!session || session.machine !== machine) return
        const expired = await expireApproval(pool, userId, cur.id, cur.runId)
        if (expired) await pushApproval(userId, expired, false)
        return
      }
      case 'run.approvalExpired': {
        const run = await getRun(pool, userId, str(m.runId))
        if (!run || run.machine !== machine) return
        const expired = await expireApproval(pool, userId, str(m.approvalId), run.id)
        if (expired) await pushApproval(userId, expired, false)
        return
      }
      case 'file.result': {
        const w = fileWaits.get(str(m.requestId))
        if (!w || w.userId !== userId || w.machine !== machine) return
        fileWaits.delete(str(m.requestId))
        w.resolve({
          path: typeof m.path === 'string' ? m.path : undefined,
          text: typeof m.text === 'string' ? m.text : undefined,
          size: typeof m.size === 'number' ? m.size : undefined,
          truncated: m.truncated === true,
          error: typeof m.error === 'string' && m.error ? m.error : undefined,
        })
        return
      }
      case 'history.result': {
        const w = historyWaits.get(str(m.requestId))
        if (!w || w.userId !== userId || w.machine !== machine) return
        historyWaits.delete(str(m.requestId))
        const list = Array.isArray(m.messages) ? (m.messages as ({ role: string; text: string } & MessageMeta)[]) : []
        w.resolve({ messages: list, error: typeof m.error === 'string' && m.error ? m.error : undefined })
        return
      }
    }
  }

  app.get('/ws', { websocket: true }, async (socket: Sock, req: FastifyRequest) => {
    const { userId, authSessionId } = req
    const q = new URL(req.url, 'http://x').searchParams
    if (q.get('role') === 'agent') {
      const machine = (q.get('machine') ?? '').trim()
      if (!machine) {
        socket.close(4400, '缺少 machine')
        return
      }
      const key = execKey(userId, machine)
      // 同一台电脑只留一条连接：开关来回拨时，新连接顶掉另一种身份的旧连接
      const oldListener = listeners.get(key)
      if (oldListener) {
        listeners.delete(key)
        try { oldListener.sock.close(4000, '被新连接顶掉') } catch {}
      }
      // exec=off：开着 AgentHub 但没开「远程执行」。只登记「在线、不接活」和工具清单，
      // 不进 executors，服务端也不会给它发任何指令；它发来的消息一律不理
      if (q.get('exec') === 'off') {
        const agents = parseAgents(q.get('agents'))
        const old = executors.get(key)
        if (old) {
          executors.delete(key)
          try { old.sock.close(4000, '被新连接顶掉') } catch {}
          pushAgents(userId)
          await serial(() => dropExecutor(userId, machine))
        }
        if (socket.readyState !== 1) return
        const me = { sock: socket, userId, authSessionId, machine }
        listeners.set(key, me)
        if (agents.length) capsByMachine.set(key, agents)
        // 在线名单（agents）没变，界面的电脑列表不会自己重拉：单独推一声
        broadcast(userId, { type: 'machines' })
        socket.on('close', () => {
          if (listeners.get(key) !== me) return
          listeners.delete(key)
          broadcast(userId, { type: 'machines' })
        })
        socket.on('error', () => {})
        return
      }
      // capabilities 是逗号分隔的能力清单：reply-branch-v1（指定回复分支）、role-v1（认模型与上下文）、mandate-v1（认 run.start.mandate，auto 档下按范围关掉 CLI 逐动作审批）
      const caps = new Set((q.get('capabilities') ?? '').split(',').map(s => s.trim()).filter(Boolean))
      // agents 是这台电脑装有哪几个工具：老客户端不带这个参数 = 不知道，保留上次上报的结果
      const agents = parseAgents(q.get('agents'))
      const me: Exec = { sock: socket, userId, authSessionId, machine, replyBranch: caps.has('reply-branch-v1'), roleV1: caps.has('role-v1'), mandateV1: caps.has('mandate-v1'), agents }
      let registered = false
      const queue: unknown[] = []
      const handle = (data: unknown) => {
        let parsed: unknown
        try {
          parsed = JSON.parse(String(data))
        } catch {
          return
        }
        void serial(() => onExecutorMessage(userId, machine, parsed)).catch(e => app.log.error(e, '处理执行器消息失败'))
      }
      // 注册完成之前到的消息先攒着，注册后按顺序处理
      socket.on('message', (data: unknown) => (registered ? handle(data) : queue.push(data)))
      socket.on('close', () => {
        if (!registered || executors.get(key)?.sock !== socket) return
        executors.delete(key)
        pushAgents(userId)
        void serial(() => dropExecutor(userId, machine)).catch(e => app.log.error(e, '处理执行器断线失败'))
      })
      socket.on('error', () => {})
      // 同一账号同一 machine 的新连接顶掉旧的；旧连接名下的 run 也一并作废
      const old = executors.get(key)
      if (old) {
        executors.delete(key)
        try {
          old.sock.close(4000, '被新连接顶掉')
        } catch {}
      }
      await serial(() => dropExecutor(userId, machine))
      if (socket.readyState !== 1) return
      executors.set(key, me)
      // 只在真的探到工具时才覆盖：老客户端不带 agents，别把它上次上报的结果抹成空
      if (agents.length) capsByMachine.set(key, agents)
      registered = true
      pushAgents(userId)
      void serial(() => drainQueue(userId, machine)).catch(e => app.log.error(e, '投递排队派发失败'))
      for (const d of queue.splice(0)) handle(d)
      return
    }

    const me: Conn = { sock: socket, userId, authSessionId }
    // 前端心跳：应用层 ping/pong。协议层 ping 浏览器/WebView 里看不到，
    // 没法用来判断"假连接"（手机切网后 socket 看着还开着，其实早就收不到消息了）
    socket.on('message', (data: unknown) => {
      try {
        if ((JSON.parse(String(data)) as { type?: string } | null)?.type !== 'ping') return
        if (socket.readyState === 1) socket.send('{"type":"pong"}')
      } catch {
        /* 非法消息忽略 */
      }
    })
    socket.on('close', () => clients.delete(me))
    socket.on('error', () => clients.delete(me))
    await serial(async () => {
    if (socket.readyState !== 1) return
    await checkReminders(userId)
    socket.send(
      JSON.stringify({
        type: 'snapshot',
        sessions: await listSessions(pool, userId, false),
        agents: agentList(userId),
        approvals: await Promise.all((await pendingApprovals(pool, userId)).map(a => withProject(userId, a))),
        goals: await listGoals(pool,userId),
        tasks: await listTasks(pool,userId),
        reminders: await Promise.all((await listReminders(pool,userId)).map(async r =>
          ({ ...r, notify: await evaluateNotify(pool,userId,{ kind:'reminder', entityType:r.entityType, entityId:r.entityId }) }))),
      }),
    )
    clients.add(me)
    })
  })

  const ping = setInterval(() => {
    for (const c of [...clients, ...executors.values()]) {
      try {
        c.sock.ping()
      } catch {
        clients.delete(c)
      }
    }
  }, 30_000)
  ping.unref()
  const reminderTimer = setInterval(() => {
    void serial(() => checkReminders()).catch(e => app.log.error(e,'检查时间提醒失败'))
  }, opts.reminderIntervalMs ?? 15_000)
  reminderTimer.unref()
  // Watchdog：独立检测回路，只提醒不干预（执行在 Claude/Codex 手里）
  const watchdogTimer = setInterval(() => {
    // 独立回路：不进事件 serial 链（检查只读 + 幂等领取，不与事件处理争抢顺序）
    void (async () => {
      for (const row of await stalledSessions(pool, stallAfterMs)) {
        if (!(await claimStalled(pool, row.userId, row.sessionId, row.eventKey))) continue
        const s = await getSession(pool, row.userId, row.sessionId)
        if (s) broadcast(row.userId, { type:'watchdog', issue:'stall', session:s })
      }
      await cleanupWatchdog(pool)
    })().catch(e => app.log.error(e, 'Watchdog 检查失败'))
  }, opts.watchdogIntervalMs ?? 60_000)
  watchdogTimer.unref()
  // 排队项过期清扫：电脑一直不上线时，不能让一周后的一次上线喷出几十个会话
  const queueTimer = setInterval(() => {
    void (async () => {
      for (const d of await expireQueued(pool, queueTtlMs)) {
        const task = await getTask(pool, d.userId, d.taskId).catch(() => undefined)
        if (task) pushTask(d.userId, task)
      }
    })().catch(e => app.log.error(e, '清理过期排队派发失败'))
  }, opts.queueSweepIntervalMs ?? 60_000)
  queueTimer.unref()
  // 项目经理：定期看有没有「人已确认、还没派出去」的任务。挑活与限额在 dispatch-manager 里，
  // 这里只把派发动作注入进去（和手动「开始」走同一个 startTaskDispatch）。
  // 跑在 serial 链里：避免和手动派发、事件处理同时抢同一个任务。
  const dispatchTimer = setInterval(() => {
    void serial(() => runDispatchTick({
      pool,
      dispatch: (userId, taskId, fallbackRoleId) => startTaskDispatch(userId, taskId, {}, fallbackRoleId),
    })).then(r => {
      if (r.dispatched || r.failed) app.log.info(r, '项目经理自动派发')
    }).catch(e => app.log.error(e, '自动派发失败'))
  }, opts.dispatchIntervalMs ?? 60_000)
  dispatchTimer.unref()
  // 完成态自动过期：done/aborted 挂太久没人确认就转入已处理，不在待处理区永久堆积；
  // waiting（授权）是真正要人拍板的，不在此列。逐条广播，各端列表即时收敛。
  const pendingExpireMs = opts.pendingExpireMs ?? 2 * 60 * 60_000
  const expireTimer = setInterval(() => {
    void (async () => {
      for (const d of await expirePending(pool, pendingExpireMs)) pushSession(d.userId, d.session, false)
    })().catch(e => app.log.error(e, '自动过期完成态失败'))
  }, 60_000)
  expireTimer.unref()
  app.addHook('onClose', async () => {
    clearInterval(ping)
    clearInterval(reminderTimer)
    clearInterval(watchdogTimer)
    clearInterval(queueTimer)
    clearInterval(dispatchTimer)
    clearInterval(expireTimer)
    for (const c of clients) c.sock.close()
    for (const c of executors.values()) c.sock.close()
  })
  return kick
}
