/**
 * Headless check for the step-review Host half: a fake Cordis context captures
 * the tool, the guard, the prompt sections, and the two routes, then drives the
 * gate through one full step → review → next step cycle. Scratch tooling.
 */
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const FILE = new URL('../index.js', import.meta.url)

/** Capture every contribution the plugin makes. */
function fakeContext() {
  const captured = { tool: undefined, guards: [], sections: [], contexts: [], routes: [], events: new Map() }
  const ctx = {
    effect(fn) { fn(); return () => {} },
    on(name, listener) { captured.events.set(name, listener); return () => {} },
    get() { return captured.services?.[arguments[0]] },
    tools: {
      register(definition) { captured.tool = definition; return () => {} },
      guard(guard) { captured.guards.push(guard); return () => {} },
    },
    systemPrompt: {
      section(section) { captured.sections.push(section); return () => {} },
      context(section) { captured.contexts.push(section); return () => {} },
    },
    connection: {
      fetch: {
        register(route) { captured.routes.push(route); return async () => {} },
      },
    },
  }
  return { ctx, captured }
}

const assert = (condition, message) => { if (!condition) throw new Error(message) }
const sessionId = 'sess-1'

// ---- load the host half ----------------------------------------------------

const followups = []
const log = []
const agent = {
  session: { id: sessionId, ownEvents: () => log },
  followup: (message) => { followups.push(message) },
}
let concluded = 0

const { ctx, captured } = fakeContext()
captured.services = {
  agents: { get: (id) => (id === sessionId ? agent : undefined) },
  connection: {
    fetch: { register: (route) => { captured.routes.push(route); return async () => {} } },
  },
}
globalThis.__ctx = ctx
globalThis.__agents = captured.services.agents
ctx.get = (name) => captured.services[name]

const host = await import(pathToFileURL(FILE.pathname).href)
assert(typeof host.apply === 'function', 'host half exports apply')
host.apply(ctx, {})
assert(captured.routes.length === 2, `expected 2 routes after apply, saw ${captured.routes.length}`)
assert(captured.tool !== undefined, 'review_step tool was not registered')
assert(captured.tool.name === 'review_step', `unexpected tool name ${captured.tool.name}`)
assert(captured.guards.length === 1, 'no guard registered')
assert(typeof captured.events.get('tools/pre-execute') === 'function', 'no pre-execute gate registered')
assert(captured.sections.length === 1 && captured.contexts.length === 1, 'prompt contributions missing')
console.log('OK  applied: tool, guard, prompt section+context, 2 routes')

// ---- session fold ----------------------------------------------------------

const emit = (type, data, seq) => {
  log.push({ type, data, seq, time: 1_700_000_000_000 + log.length })
  captured.events.get('session/event')({ id: sessionId }, { type, data, seq })
}
emit('turn/start', { turn: 3 })

const guardFor = (name) => captured.guards[0]({ name, agent })
assert(guardFor('write') === undefined, 'write must be allowed before a step finishes')

// A finished leaf in a turn that edited nothing must not freeze the turn: an
// install or investigation step keeps its ordinary behavior.
emit('tool/call', { turn: 3, step: 1, callId: 'n0', name: 'timeline_tasks', arguments: JSON.stringify({ tree: 't1', tasks: [{ id: 'a', status: 'done' }] }) })
emit('tool/result', { turn: 3, step: 1, message: { source: { callId: 'n0' } } })
assert(guardFor('bash') === undefined, 'a leaf finished without file edits must not freeze')
assert(captured.contexts[0].text({ agent }).includes('暂停本回合'), 'a fileless leaf gets the pause wording')
console.log('OK  a leaf finished without file edits does not freeze')
emit('turn/start', { turn: 3 })

// A timeline update that only starts a leaf must not freeze the turn.
emit('tool/call', { turn: 3, step: 1, callId: 'c1', name: 'timeline_tasks', arguments: JSON.stringify({ tree: 't1', tasks: [{ id: 'a', status: 'active' }] }) })
emit('tool/result', { turn: 3, step: 1, message: { source: { callId: 'c1' } } })
assert(guardFor('write') === undefined, 'starting a leaf must not freeze the turn')
console.log('OK  starting a leaf leaves edits allowed')

// Finishing a leaf after editing files freezes mutations until the gate is answered.
emit('tool/call', { turn: 3, step: 1, callId: 'c3', name: 'write', arguments: JSON.stringify({ file_path: 'drivers/a.c' }) })
emit('tool/result', { turn: 3, step: 1, message: { source: { callId: 'c3' } } })
emit('tool/call', { turn: 3, step: 1, callId: 'c2', name: 'timeline_tasks', arguments: JSON.stringify({ tree: 't1', tasks: [{ id: 'a', status: 'done' }] }) })
emit('tool/result', { turn: 3, step: 1, message: { source: { callId: 'c2' } } })
const denial = guardFor('write')
assert(typeof denial === 'object' && denial.code === undefined, 'guard must return a denial object')
assert(String(denial.reason).includes('review_step'), `denial must name the tool: ${denial.reason}`)
assert(guardFor('read') === undefined, 'read-only tools must stay allowed')
console.log('OK  finished leaf freezes edits:', denial.reason.slice(0, 40) + '…')

// The pre-execute gate must deny the same calls before the approval path.
const preExecute = captured.events.get('tools/pre-execute')
const decision = await preExecute({ name: 'write', agent }, () => Promise.resolve({ kind: 'allow' }))
assert(decision.kind === 'deny', `pre-execute must deny a frozen write: ${JSON.stringify(decision)}`)
const allowed = await preExecute({ name: 'read', agent }, () => Promise.resolve({ kind: 'allow' }))
assert(allowed.kind === 'allow', 'pre-execute must pass read-only calls through')
console.log('OK  pre-execute denies frozen writes before any approval prompt')

const pendingContext = captured.contexts[0].text({ agent })
assert(pendingContext.includes('review_step'), 'pending context must ask for the tool')

// ---- the step tool ---------------------------------------------------------

const result = captured.tool.execute(
  { step: '锁序改造', summary: '放锁后再调 zvfs，避免 ABBA。', files: ['drivers/a.c'], notes: '看 mmap 路径。' },
  { agent, callId: 'call-9', concludeTurn: () => { concluded += 1 } },
)
assert(result.content.includes('锁序改造'), 'tool result must name the step')
assert(result.content.includes('本步自述：放锁后再调 zvfs'), `tool result must carry the step account: ${result.content}`)
assert(result.content.includes('改动文件：drivers/a.c'), 'tool result must list the changed files')
assert(concluded === 1, 'review_step must conclude the turn')
console.log('OK  review_step concluded the turn and recorded the gate')

// ---- state route -----------------------------------------------------------

const stateRoute = captured.routes.find(route => route.path === '/api/step-review.state')
const stateResponse = await stateRoute.fetch(new Request(`http://local/api/step-review.state?sessionId=${sessionId}`))
const state = await stateResponse.json()
assert(state.gate?.step === '锁序改造', `state route did not serve the gate: ${JSON.stringify(state)}`)
assert(state.decided === null, 'a fresh gate must be undecided')
assert(state.turn === 3, 'gate must carry its turn')
console.log('OK  state route serves the waiting gate')

// ---- submit route: changes requested --------------------------------------

const submitRoute = captured.routes.find(route => route.path === '/api/step-review.submit')
// A verdict aimed at another turn must not land on this one.
const stale = await submitRoute.fetch(new Request('http://local/api/step-review.submit', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId, turn: 99, decision: 'approve' }),
}))
assert(stale.status === 409, `a stale turn must conflict, saw ${stale.status}`)
assert((await stale.json()).code === 'stale', 'the refusal must name itself stale')
const closed = await submitRoute.fetch(new Request('http://local/api/step-review.submit', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId: 'nope', decision: 'approve' }),
}))
assert(closed.status === 404, 'unknown session must stay 404')
console.log('OK  a verdict for another turn is refused as stale')

const reply = await submitRoute.fetch(new Request('http://local/api/step-review.submit', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    sessionId,
    decision: 'comment',
    comments: [{ path: 'drivers/a.c', side: 'new', line: 11, text: '这里应该先放锁' }],
  }),
}))
assert(reply.status === 200, `submit failed with ${reply.status}`)
assert(followups.length === 1, `expected one followup, saw ${followups.length}`)
const message = followups[0]
assert(message.role === 'user', 'a verdict still arrives as user-role input')
assert(message.source.kind === 'step-review-verdict', 'a verdict must carry its own source kind')
assert(message.source.form === 'notice', 'a verdict must render as a compact notice, not a bubble')
const text = message.content.map(block => block.text).join('\n')
assert(text.includes('审阅意见（1 条）'), `message must summarize the review: ${text.slice(0, 120)}`)
assert(text.includes('drivers/a.c:11'), 'message must anchor the comment to its line')
assert(text.includes('这里应该先放锁'), 'message must carry the comment text')
assert(text.includes('review_step'), 'message must tell the agent how to resubmit')
console.log('OK  submit delivered the review as a user message')

// A second submit for the same gate must be refused.
const again = await submitRoute.fetch(new Request('http://local/api/step-review.submit', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId, decision: 'approve' }),
}))
assert(again.status === 409, `a second submit must conflict, saw ${again.status}`)
console.log('OK  a gate cannot be reviewed twice')

// ---- next turn resets the gate -------------------------------------------

emit('turn/start', { turn: 4 })
const cleared = await stateRoute.fetch(new Request(`http://local/api/step-review.state?sessionId=${sessionId}`))
const clearedState = await cleared.json()
assert(clearedState.gate === null && clearedState.decided === null, 'a new turn must clear the gate')
assert(guardFor('write') === undefined, 'a new turn must unfreeze edits')
console.log('OK  next turn cleared the gate and unfroze edits')

// ---- a review with no waiting step ---------------------------------------

const plainReview = await submitRoute.fetch(new Request('http://local/api/step-review.submit', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId, turn: 4, decision: 'comment', comments: [{ path: 'drivers/a.c', side: 'new', line: 20, text: '这一行也要改' }] }),
}))
assert(plainReview.status === 200, `a plain review must be accepted, saw ${plainReview.status}`)
assert((await plainReview.json()).mode === 'plain', 'a plain review must report its mode')
const plainText = followups.at(-1).content.map(block => block.text).join('\n')
assert(plainText.includes('代码审阅意见（1 条）'), `plain review must say what it is: ${plainText.slice(0, 120)}`)
assert(plainText.includes('drivers/a.c:20'), 'plain review must anchor its comment')
assert(!plainText.includes('步骤'), 'a plain review must not claim a step')

const emptyReview = await submitRoute.fetch(new Request('http://local/api/step-review.submit', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId, turn: 4, decision: 'comment', comments: [] }),
}))
assert(emptyReview.status === 409, `an empty review must conflict, saw ${emptyReview.status}`)
assert((await emptyReview.json()).code === 'empty', 'the refusal must name itself empty')

const gatelessApprove = await submitRoute.fetch(new Request('http://local/api/step-review.submit', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId, turn: 4, decision: 'approve' }),
}))
assert(gatelessApprove.status === 409, `approving without a gate must conflict, saw ${gatelessApprove.status}`)
assert((await gatelessApprove.json()).code === 'no-gate', 'the refusal must name the missing gate')
console.log('OK  a plain review is delivered; empty and gateless approvals are refused')

// ---- approve path --------------------------------------------------------

// A turn that edited a file makes its step a review step.
emit('tool/call', { turn: 4, step: 1, callId: 'c4', name: 'edit', arguments: JSON.stringify({ file_path: 'Kconfig' }) })
emit('tool/result', { turn: 4, step: 1, message: { source: { callId: 'c4' } } })
captured.tool.execute({ step: '第二步', summary: '新增 Kconfig 开关。' }, { agent, callId: 'call-10', concludeTurn: () => { concluded += 1 } })
const approved = await submitRoute.fetch(new Request('http://local/api/step-review.submit', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId, decision: 'approve' }),
}))
assert(approved.status === 200, `approve failed with ${approved.status}`)
const approveText = followups.at(-1).content.map(block => block.text).join('\n')
assert(approveText.includes('审阅通过'), `approve message wrong: ${approveText.slice(0, 80)}`)

// A step that edited nothing is a pause only: approving it reads as "continue".
emit('turn/start', { turn: 5 })
captured.tool.execute({ step: '装工具', summary: '安装了 understand skills。', review: false }, { agent, callId: 'call-12', concludeTurn: () => { concluded += 1 } })
const resumed = await submitRoute.fetch(new Request('http://local/api/step-review.submit', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId, turn: 5, decision: 'approve' }),
}))
assert(resumed.status === 200, `pausing step failed to resume: ${resumed.status}`)
const resumeText = followups.at(-1).content.map(block => block.text).join('\n')
assert(resumeText.includes('已完成'), `pause-only step must not claim a review: ${resumeText.slice(0, 80)}`)
assert(!resumeText.includes('审阅通过'), 'a pause-only step is not a review approval')
assert(followups.at(-1).source.summary.includes('继续'), 'the notice of a pause-only step must say continue')
console.log('OK  a pause-only step resumes with continue wording')

// A verdict with only a note is a revision, not an approval.
captured.tool.execute({ step: '第三步', summary: '补 Kconfig 依赖。' }, { agent, callId: 'call-11', concludeTurn: () => { concluded += 1 } })
const noted = await submitRoute.fetch(new Request('http://local/api/step-review.submit', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId, decision: 'approve', note: '别忘了 Kconfig 依赖' }),
}))
assert(noted.status === 200, `noted verdict failed with ${noted.status}`)
const notedText = followups.at(-1).content.map(block => block.text).join('\n')
assert(notedText.includes('总体说明：别忘了 Kconfig 依赖'), `note lost: ${notedText.slice(0, 120)}`)
assert(!notedText.includes('审阅通过'), 'a note must not be an approval')
console.log('OK  a note-only verdict is delivered as a revision')

// Completing a task through its counter, not its status, also ends the step.
emit('turn/start', { turn: 5 })
emit('tool/call', { turn: 5, step: 1, callId: 'c8', name: 'apply_patch', arguments: '{}' })
emit('tool/result', { turn: 5, step: 1, message: { source: { callId: 'c8' } } })
emit('tool/call', { turn: 5, step: 1, callId: 'c9', name: 'timeline_tasks', arguments: JSON.stringify({ tree: 't1', tasks: [{ id: 'a', done: [2, 2] }] }) })
emit('tool/result', { turn: 5, step: 1, message: { source: { callId: 'c9' } } })
assert(guardFor('write') !== undefined, 'a filled done counter must freeze the turn')
console.log('OK  a filled done counter also ends the step')
console.log('OK  approve message:', approveText.split('\n')[0])

// ---- unknown session -----------------------------------------------------

const missing = await submitRoute.fetch(new Request('http://local/api/step-review.submit', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId: 'nope', decision: 'approve' }),
}))
assert(missing.status === 404, `unknown session must be 404, saw ${missing.status}`)
console.log('OK  unknown session refused with 404')

// ---- recovery after a plugin reload ---------------------------------------

// A fresh instance has an empty cache; the log still shows a step waiting.
emit('turn/start', { turn: 9 })
const logBeforeCall = log.length
log.push({
  type: 'tool/call',
  data: { callId: 'call-rec', name: 'review_step', arguments: JSON.stringify({ step: '恢复的步骤', summary: '插件重载后仍待审。', files: ['a.c'] }) },
  seq: 900,
})
log.push({ type: 'workspace/changes', data: { turn: 9 }, seq: 901 })
log.push({ type: 'turn/end', data: { turn: 9, reason: { kind: 'completed' } }, seq: 902 })

const fresh = fakeContext()
fresh.captured.services = {
  agents: { get: (id) => (id === sessionId ? agent : undefined) },
  connection: { fetch: { register: (route) => { fresh.captured.routes.push(route); return async () => {} } } },
}
fresh.ctx.get = (name) => fresh.captured.services[name]
host.apply(fresh.ctx, {})
const freshState = fresh.captured.routes.find(route => route.path === '/api/step-review.state')
const recoveredResponse = await freshState.fetch(new Request(`http://local/api/step-review.state?sessionId=${sessionId}`))
const recovered = await recoveredResponse.json()
assert(recovered.gate?.step === '恢复的步骤', `the gate must be recovered from the log: ${JSON.stringify(recovered)}`)
assert(recovered.gate?.changesSeq === 901, 'the recovery must carry the turn change sequence')
console.log('OK  a reloaded plugin recovers the pending gate from the session log')

// The freeze applies again mid-turn, and the recovered gate can be approved.
const freshGuard = fresh.captured.guards[0]
assert(freshGuard({ name: 'write', agent }) !== undefined, 'edits must stay frozen after recovery')
const freshSubmit = fresh.captured.routes.find(route => route.path === '/api/step-review.submit')
const recoveredApprove = await freshSubmit.fetch(new Request('http://local/api/step-review.submit', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId, turn: 9, decision: 'approve' }),
}))
assert(recoveredApprove.status === 200, `approving a recovered gate failed with ${recoveredApprove.status}`)
assert(followups.at(-1).content.map(block => block.text).join('\n').includes('审阅通过'), 'the recovered approval must reach the agent')
console.log('OK  the recovered gate can be approved and unfreezes the step')

// Once a turn begins after the verdict, nothing is waiting.
log.push({ type: 'turn/start', data: { turn: 10 }, seq: 910, time: 1 })
fresh.captured.events.get('session/event')({ id: sessionId }, { type: 'turn/start', data: { turn: 10 }, seq: 910 })
const settled = await freshState.fetch(new Request(`http://local/api/step-review.state?sessionId=${sessionId}`))
assert((await settled.json()).gate === null, 'a later turn boundary must retire the recovered gate')
console.log('OK  a later turn retires the recovered gate')

console.log('\nALL HOST CHECKS PASSED')
