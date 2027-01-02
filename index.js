/**
 * Step-review: Host half.
 *
 * Turns feature work into review-gated steps. The agent finishes one Timeline
 * leaf per turn, then calls `review_step`: that records the gate and ends the
 * turn through `exec.concludeTurn()`, so the turn's own change comparison is
 * exactly this step. The browser half renders the gate with a line-level diff
 * review and posts the verdict to `/api/step-review.submit`, which queues the
 * next turn as an ordinary user message.
 *
 * The plugin keeps a derived cache only: the committed session log already
 * holds the plan and the changes, so a restart loses at most one unanswered
 * gate, never authorization to keep editing.
 */
import { randomUUID } from 'node:crypto'

/** Host half identity; the browser half ships from the same package. */
export const name = 'step-review'

/** The registry and prompt surfaces this plugin contributes to. */
export const inject = ['tools', 'systemPrompt']

/** Gate state the browser half renders. */
const STATE_PATH = '/api/step-review.state'

/** Verdict the browser half submits. */
const SUBMIT_PATH = '/api/step-review.submit'

/** Bounds that keep one review readable and cheap to deliver. */
const MAX_COMMENTS = 200
const MAX_COMMENT_CHARS = 4000
const MAX_STEP_CHARS = 160
const MAX_SUMMARY_CHARS = 4000

/** Defaults for a bundle row that declares no config. */
const DEFAULTS = {
  stepTool: 'review_step',
  // Delegation is denied too: a subagent runs in its own session, which a
  // session-keyed freeze cannot see.
  denyTools: ['write', 'edit', 'apply_patch', 'str_replace_editor', 'bash', 'subagent', 'subagent_fork'],
}

/** Session-scoped gate cache, keyed by session id. */
class Gates {
  constructor() {
    this.bySession = new Map()
  }

  /** The mutable record of one session, created on first use. */
  of(sessionId) {
    let record = this.bySession.get(sessionId)
    if (record === undefined) {
      record = {
        turn: 0,
        changesSeq: null,
        leafDone: false,
        gate: null,
        decided: null,
        calls: new Map(),
      }
      this.bySession.set(sessionId, record)
    }
    return record
  }

  /** Drop one session's cache; its committed log still carries the plan. */
  forget(sessionId) {
    this.bySession.delete(sessionId)
  }

  /**
   * Whether further workspace mutation is frozen for review.
   * A gate the reviewer answered stops freezing: resuming is the job of the
   * user message that answer queued.
   */
  frozen(sessionId) {
    const record = this.bySession.get(sessionId)
    if (record === undefined || record.decided !== null) return false
    return record.gate !== null || record.leafDone
  }

  /** The shape the browser half reads. */
  view(sessionId) {
    const record = this.bySession.get(sessionId)
    if (record === undefined) return { turn: 0, gate: null, decided: null, changesSeq: null }
    return {
      turn: record.turn,
      gate: record.gate,
      decided: record.decided,
      changesSeq: record.changesSeq,
    }
  }
}

/** One reviewer comment as a message bullet, or undefined when it says nothing. */
function commentLine(comment) {
  if (typeof comment !== 'object' || comment === null) return undefined
  const { path, line, side, text } = comment
  if (typeof path !== 'string' || path === '') return undefined
  if (typeof text !== 'string' || text.trim() === '') return undefined
  const anchor = Number.isSafeInteger(line) && line > 0 ? `${path}:${line}` : path
  const where = side === 'old' ? `${anchor}（修改前）` : anchor
  // One bullet per comment: an embedded newline would break the delivered list,
  // so inner line breaks become separators.
  const body = text.trim().slice(0, MAX_COMMENT_CHARS).replace(/\r?\n+/g, '；')
  return `- \`${where}\` — ${body}`
}

/** Trimmed string argument bounded to a field, or the fallback. */
function bounded(value, limit, fallback) {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed === '' ? fallback : trimmed.slice(0, limit)
}

/**
 * Whether a `tool/call` argument string completes at least one task. A tool
 * call may complete a task either with `status: 'done'` or by filling its
 * `done` counter, and both forms end the step.
 */
function marksLeafDone(rawArguments) {
  if (typeof rawArguments !== 'string' || rawArguments === '') return false
  let args
  try {
    args = JSON.parse(rawArguments)
  } catch {
    return false
  }
  if (typeof args !== 'object' || args === null || !Array.isArray(args.tasks)) return false
  return args.tasks.some((task) => {
    if (typeof task !== 'object' || task === null) return false
    if (task.status === 'done') return true
    return Array.isArray(task.done) && task.done.length === 2
      && task.done[0] === task.done[1] && task.done[1] > 0
  })
}

/**
 * Install the gate: one tool, one guard, one prompt section, two routes.
 * @param ctx - plugin context.
 * @param input - the bundle row's config, when it declares one.
 */
export function apply(ctx, input) {
  const config = { ...DEFAULTS, ...(input ?? {}) }
  const denyTools = Array.isArray(config.denyTools) ? config.denyTools : DEFAULTS.denyTools
  const stepTool = typeof config.stepTool === 'string' && config.stepTool !== ''
    ? config.stepTool
    : DEFAULTS.stepTool
  const gates = new Gates()

  // ---- derived state from the committed session log -------------------------

  ctx.on('session/event', (session, event) => {
    const record = gates.of(session.id)
    switch (event.type) {
      case 'turn/start':
        // A new turn only starts from user input, which is the reviewer resuming.
        record.turn = event.data.turn
        record.gate = null
        record.decided = null
        record.changesSeq = null
        record.leafDone = false
        record.calls.clear()
        return
      case 'workspace/changes':
        // The browser half reads this turn's comparison from the shipped routes.
        if (event.data.turn === record.turn) record.changesSeq = event.seq
        return
      case 'tool/call':
        record.calls.set(String(event.data.callId), {
          name: event.data.name,
          leafDone: event.data.name === 'timeline_tasks' && marksLeafDone(event.data.arguments),
        })
        return
      case 'tool/result': {
        const callId = String(event.data.message.source.callId)
        const call = record.calls.get(callId)
        record.calls.delete(callId)
        // A leaf that reached done is the step boundary, whether or not the call
        // that finished it also opened the gate.
        if (call?.leafDone === true && event.data.error === undefined) record.leafDone = true
        return
      }
      default:
    }
  }, { global: true })

  ctx.on('agent/disposed', ({ agent }) => {
    gates.forget(agent.session.id)
  }, { global: true })

  ctx.effect(() => () => {
    for (const sessionId of [...gates.bySession.keys()]) gates.forget(sessionId)
  }, 'step-review: gate cache')

  // ---- recovery from the committed log ------------------------------------

  /**
   * Rebuild the gate a reloaded plugin lost. The step tool call is durable, so
   * the last one with no later turn boundary is still waiting for its verdict:
   * every way to answer it — approval, a comment review, or any message —
   * starts a turn, and a turn start is what retires it.
   * @param sessionId - session whose log to read.
   * @returns the pending gate, or null when nothing is waiting.
   */
  const recoverGate = (sessionId) => {
    const session = ctx.get('agents')?.get(sessionId)?.session
    if (session === undefined || typeof session.ownEvents !== 'function') return null
    const events = session.ownEvents()
    let call
    let turn = 0
    let changesSeq = null
    for (let at = events.length - 1; at >= 0; at -= 1) {
      const event = events[at]
      if (event.type === 'turn/start') {
        // A turn began after the last step tool call: its verdict already arrived.
        if (call === undefined) return null
        turn = event.data.turn
        break
      }
      if (event.type === 'workspace/changes' && changesSeq === null) changesSeq = event.seq
      if (call === undefined && event.type === 'tool/call' && event.data.name === stepTool) call = event
    }
    if (call === undefined) return null
    let args = {}
    try {
      args = JSON.parse(call.data.arguments)
    } catch {
      // A truncated argument list still names the step the reviewer must judge.
    }
    const gate = {
      turn,
      step: bounded(args.step, MAX_STEP_CHARS, '未命名的步骤'),
      summary: bounded(args.summary, MAX_SUMMARY_CHARS, ''),
      files: Array.isArray(args.files) ? args.files.filter(path => typeof path === 'string').slice(0, 200) : [],
      notes: bounded(args.notes, MAX_SUMMARY_CHARS, ''),
      changesSeq,
      callId: String(call.data.callId),
      createdAt: call.time ?? Date.now(),
      recovered: true,
    }
    // Adopt it so the verdict path and the freeze see the same gate.
    const record = gates.of(sessionId)
    record.gate = gate
    record.turn = turn
    record.changesSeq = changesSeq
    record.decided = null
    return gate
  }

  /** The gate in force for a session: the cached one, or the one its log still shows. */
  const gateOf = (sessionId) => {
    const record = gates.of(sessionId)
    if (record.gate !== null) return record.gate
    return recoverGate(sessionId)
  }

  // ---- the freeze: no workspace mutation while a step waits for review ------

  /** The denial reason for one frozen call, or undefined when it may run. */
  const freezeReason = (exec) => {
    const agent = exec.agent
    if (agent === undefined) return undefined
    if (!denyTools.includes(exec.name)) return undefined
    // A reloaded plugin has an empty cache but not an empty log: the same gate
    // must still stop edits mid-turn.
    if (!gates.frozen(agent.session.id) && gateOf(agent.session.id) === null) return undefined
    const step = gates.of(agent.session.id).gate?.step ?? '当前叶子'
    return `「${step}」已完成，本回合冻结等待用户审阅。立即调用 ${stepTool} 提交本步并结束回合；`
      + '不要继续修改文件，也不要换其他方式绕过去。'
  }

  // Deny before the approval path, so a frozen call neither prompts the user nor
  // depends on the guard running.
  ctx.on('tools/pre-execute', (exec, next) => {
    const reason = freezeReason(exec)
    if (reason === undefined) return next()
    return Promise.resolve({ kind: 'deny', reason, info: { name: 'StepReview', code: 'STEP_AWAITING_REVIEW' } })
  }, { global: true, prepend: true })

  // The guard is the monotonic backstop: no later listener can turn this into
  // permission.
  ctx.effect(() => ctx.tools.guard((exec) => {
    const reason = freezeReason(exec)
    if (reason === undefined) return undefined
    return { reason, info: { name: 'StepReview', code: 'STEP_AWAITING_REVIEW', reason: 'review-pending' } }
  }), 'step-review: mutation freeze')

  // ---- the step tool -------------------------------------------------------

  ctx.effect(() => ctx.tools.register({
    name: stepTool,
    description: 'Finish one Timeline step and stop the turn for user review. Call this exactly once '
      + 'after a step is complete and verified, instead of starting the next step. It records the '
      + 'summary, freezes further edits in this turn, and ends the turn so the user can review the '
      + "step's diff and either approve it or request changes. Their verdict arrives as the next message.",
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['step', 'summary'],
      properties: {
        step: {
          type: 'string',
          description: 'Short title of the completed step, matching the Timeline leaf title.',
        },
        summary: {
          type: 'string',
          description: 'What changed and why: the mechanism, the files touched, and the evidence it works.',
        },
        files: {
          type: 'array',
          description: 'Repo-relative paths this step changed, most important first.',
          items: { type: 'string' },
        },
        notes: {
          type: 'string',
          description: 'What the reviewer should look at closely, and the risks you are unsure about.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['content'],
        properties: { content: { type: 'string' } },
      },
      render: (_args, value) => [{ type: 'text', text: value.content }],
    },
    execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error(`${stepTool} requires an agent session`)
      const sessionId = agent.session.id
      const record = gates.of(sessionId)
      const step = bounded(args.step, MAX_STEP_CHARS, '未命名的步骤')
      const summary = bounded(args.summary, MAX_SUMMARY_CHARS, '')
      const files = Array.isArray(args.files)
        ? args.files.filter(path => typeof path === 'string' && path !== '').slice(0, 200)
        : []
      record.gate = {
        turn: record.turn,
        step,
        summary,
        files,
        notes: bounded(args.notes, MAX_SUMMARY_CHARS, ''),
        // The comparison this step's review reads; the browser half routes it.
        changesSeq: record.changesSeq,
        callId: String(exec.callId),
        createdAt: Date.now(),
      }
      record.decided = null
      record.leafDone = true
      // End the turn here: the step ends with its own change comparison, and the
      // reviewer's verdict arrives as the next user message.
      exec.concludeTurn()
      return {
        content: `第 ${record.turn} 回合的步骤「${step}」已提交审阅，本回合结束。`
          + '用户会点开改动的文件在右侧逐行写意见，或用「已编辑文件」下方的「通过」按钮放行；'
          + '在收到用户的下一条消息之前不要继续实施。'
          + (summary === '' ? '' : `\n\n本步自述：${summary}`)
          + (files.length === 0 ? '' : `\n\n改动文件：${files.join('、')}`),
      }
    },
  }), 'step-review: step tool')

  // ---- guidance ------------------------------------------------------------

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'step-review:protocol',
    order: 118,
    interpolate: false,
    text: () => `## 分步审阅门禁（step-review）
本会话采用「严格分步 + 每步审阅」，由用户的审阅结论决定是否进入下一步：
- 只读问答、查代码、给结论这类不修改文件的回合不需要建树，也不需要 review_step；只要本回合要改代码或配置，就必须先建树再逐叶子推进。
- 每回合只推进一个时间线叶子（Timeline leaf）。动手前先用 timeline_* 把工作拆成可验证的叶子，并且只把当前这一个叶子设为 active。
- 该叶子完成并自测/编译通过后，先**把本步的结论写成正常的回复正文**（改了什么、为什么、证据/清单/结果，用户直接看这份文字），然后再调用 \`${stepTool}\`。
- \`${stepTool}\` 会**立即结束本回合**：调用之后不会再有机会补写正文。所以不要写"下面是清单："却把清单放进工具调用，也不要把结论只留在命令输出里——正文就是用户看到的那份。
- \`${stepTool}\` 的参数：step 是叶子标题，summary 是本步自述（同一批结论的简版），files 列出改动文件，notes 指出希望审阅者重点检查的地方和你尚不确定的风险。
- 调用之后不要再改代码、不要再推进下一个叶子、也不要再更新计划状态。
- 用户审阅通过后的下一条消息会告诉你继续下一个叶子；用户给出审阅意见时，先按意见修改，再对同一个叶子重新调用 \`${stepTool}\` 提交复审。
- 等待审阅期间 ${denyTools.join('、')} 会被拒绝；被拒绝时不要重试，也不要换其他工具绕过，直接结束本回合。`,
  }), 'step-review: protocol section')

  ctx.effect(() => ctx.systemPrompt.context({
    name: 'step-review:pending',
    order: 118,
    required: true,
    interpolate: false,
    text: ({ agent }) => {
      if (agent === undefined) return ''
      const record = gates.bySession.get(agent.session.id)
      if (record === undefined || record.decided !== null || record.gate !== null || !record.leafDone) return ''
      return `时间线叶子已标记完成，但还没提交审阅。立即调用 \`${stepTool}\` 结束本步；`
        + '在用户审阅之前不要修改文件，也不要开始下一个叶子。'
    },
  }), 'step-review: pending context')

  // ---- browser routes ------------------------------------------------------

  const connection = ctx.get('connection')
  if (connection === undefined) return
  ctx.effect(() => {
    const disposeState = connection.fetch.register({
      path: STATE_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: (request) => {
        const sessionId = new URL(request.url).searchParams.get('sessionId')
        if (sessionId === null || sessionId === '') return Promise.resolve(new Response('Missing sessionId.', { status: 400 }))
        const view = gates.view(sessionId)
        if (view.gate === null && view.decided === null) {
          const recovered = recoverGate(sessionId)
          if (recovered !== null) return Promise.resolve(Response.json({ ...view, gate: recovered }, { headers: { 'cache-control': 'no-store' } }))
        }
        return Promise.resolve(Response.json(view, { headers: { 'cache-control': 'no-store' } }))
      },
    })
    const disposeSubmit = connection.fetch.register({
      path: SUBMIT_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => submit(ctx, gates, stepTool, gateOf, request),
    })
    return () => {
      void disposeState()
      void disposeSubmit()
    }
  }, 'step-review: routes')
}

/**
 * Apply one reviewer verdict: format it as the user's next message, queue that
 * turn, and record the decision so the gate stops freezing edits.
 * @param ctx - plugin context carrying the agent registry.
 * @param gates - gate cache.
 * @param stepTool - configured tool name, named in the delivered message.
 * @param gateOf - the gate in force for a session, including one recovered from its log.
 * @param request - the browser's submission.
 * @returns the browser's acknowledgement.
 */
async function submit(ctx, gates, stepTool, gateOf, request) {
  let body
  try {
    body = await request.json()
  } catch {
    return new Response('Malformed review submission.', { status: 400 })
  }
  if (typeof body !== 'object' || body === null) return new Response('Malformed review submission.', { status: 400 })
  const sessionId = body.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') return new Response('Missing sessionId.', { status: 400 })
  const agent = ctx.get('agents')?.get(sessionId)
  if (agent === undefined) return new Response('Session is not live.', { status: 404 })
  const record = gates.of(sessionId)
  const comments = Array.isArray(body.comments)
    ? body.comments.slice(0, MAX_COMMENTS).map(commentLine).filter(line => line !== undefined)
    : []
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, MAX_COMMENT_CHARS) : ''

  const pending = gateOf(sessionId)
  // Reviewing a turn that no step is waiting on is an ordinary code review: it
  // still reaches the agent as the user's next message, just without a verdict.
  if (pending === null) {
    if (body.decision === 'approve') return conflict('no-gate', 'No step is waiting for approval.')
    if (comments.length === 0 && note === '') return conflict('empty', 'Nothing to send: write a comment first.')
    const turn = Number.isSafeInteger(body.turn) ? body.turn : '?'
    const lines = [`第 ${turn} 轮的代码审阅意见（${comments.length} 条）：`, '']
    if (comments.length > 0) lines.push(...comments, '')
    if (note !== '') lines.push(`总体说明：${note}`, '')
    lines.push('请逐条回应这些意见：需要改的改代码，需要解释的说明原因与现状（也可能只需回答或确认）。'
      + '完成后逐条说明每条意见你怎么处理的。')
    deliver(agent, `第 ${turn} 轮审阅意见 · ${comments.length} 条`, lines)
    return Response.json({ ok: true, decision: 'comment', comments: comments.length, mode: 'plain' },
      { headers: { 'cache-control': 'no-store' } })
  }
  // The gate refusals stay distinguishable, so the reviewer is told which one
  // happened instead of the submission being silently dropped.
  if (record.decided !== null) return conflict('decided', 'This step was already reviewed.')
  if (Number.isSafeInteger(body.turn) && body.turn !== pending.turn) {
    return conflict('stale', `This review targets turn ${body.turn}; the waiting step is turn ${pending.turn}.`)
  }

  // Approving means "nothing to change"; anything attached makes it a revision.
  const approve = body.decision === 'approve' && comments.length === 0 && note === ''
  const gate = pending
  const lines = []
  if (approve) {
    lines.push(`第 ${gate.turn} 轮的步骤「${gate.step}」审阅通过。`,
      `继续下一个时间线叶子；仍遵守每回合只推进一个叶子、完成后调用 ${stepTool} 的规则。`)
  } else {
    lines.push(`第 ${gate.turn} 轮的步骤「${gate.step}」审阅意见（${comments.length} 条）：`, '')
    if (comments.length > 0) lines.push(...comments, '')
    if (note !== '') lines.push(`总体说明：${note}`, '')
    lines.push(`请逐条回应这些意见：需要改的改代码，需要解释的说明原因与现状（也可能只需回答或确认）。`
      + `处理完对同一个叶子再次调用 ${stepTool} 提交复审；不要开始下一个叶子。`)
  }
  record.decided = approve ? 'approve' : 'comment'
  deliver(agent, approve
    ? `第 ${gate.turn} 步「${gate.step}」审阅通过`
    : `第 ${gate.turn} 步审阅意见 · ${comments.length} 条`, lines)
  return Response.json({ ok: true, decision: record.decided, comments: comments.length },
    { headers: { 'cache-control': 'no-store' } })
}

/**
 * Queue one message from the reviewer as the agent's next turn. A turn can only
 * start from user input, but the verdict is not a typed prompt: a `notice`
 * source renders it as one compact row in the transcript, expanded on demand.
 * @param agent - session owner that will receive the turn.
 * @param summary - the collapsed row's one-line account.
 * @param lines - model-facing content.
 */
function deliver(agent, summary, lines) {
  agent.followup({
    id: randomUUID(),
    role: 'user',
    source: { kind: 'step-review-verdict', form: 'notice', summary },
    content: [{ type: 'text', text: lines.join('\n') }],
  })
}

/** One refusal the browser half can tell apart from the others. */
function conflict(code, message) {
  return Response.json({ ok: false, code, message }, { status: 409, headers: { 'cache-control': 'no-store' } })
}
