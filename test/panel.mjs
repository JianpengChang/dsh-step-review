/**
 * Headless check for the step-review browser half: a tiny hook runtime plus a
 * fake fetch, so the diff panel and the pass control run without a browser.
 * Scratch tooling; not shipped.
 */
import { readFileSync } from 'node:fs'

const FILE = new URL('../client.js', import.meta.url)

const h = (type, props, ...children) => ({
  type,
  props: props ?? {},
  children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false),
})

/** The hook runtime currently painting one component. */
let current

const react = {
  createElement: h,
  useState: (...args) => current.useState(...args),
  useRef: (...args) => current.useRef(...args),
  useMemo: (...args) => current.useMemo(...args),
  useCallback: (...args) => current.useCallback(...args),
  useEffect: (...args) => current.useEffect(...args),
}

/** Load the bundle the way the page does and return its exports. */
function loadBundle() {
  const code = readFileSync(FILE, 'utf8')
  let registration
  globalThis.window = { __ModuleLoader__: { load(entry) { registration = entry } } }
  new Function(code)()
  if (!registration) throw new Error('bundle did not register')
  return registration.factory((spec) => {
    if (spec === 'react') return react
    throw new Error(`unexpected module ${spec}`)
  })
}

/** Mount one component with positional hooks, shallow-dep effects, and async repaint. */
function mount(Component, props) {
  const states = []
  const deps = []
  const refs = []
  let position = 0
  let scheduled = false
  let tree

  const paint = () => {
    position = 0
    current = {
      useState(initial) {
        const at = position++
        if (!(at in states)) states[at] = typeof initial === 'function' ? initial() : initial
        return [states[at], (value) => {
          const next = typeof value === 'function' ? value(states[at]) : value
          if (Object.is(next, states[at])) return
          states[at] = next
          schedule()
        }]
      },
      useRef(initial) {
        const at = position++
        if (!(at in refs)) refs[at] = { current: initial }
        return refs[at]
      },
      useMemo(factory) { position++; return factory() },
      useCallback(callback) { position++; return callback },
      useEffect(effect, list) {
        const at = position++
        const previous = deps[at]
        const changed = previous === undefined || list === undefined || list.length !== previous.length
          || list.some((value, index) => !Object.is(value, previous[index]))
        deps[at] = list
        if (changed) effect()
      },
    }
    tree = Component(props)
  }

  const schedule = () => {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => { scheduled = false; paint() })
  }

  paint()
  return { get tree() { return tree }, paint }
}

/** Route table for the panel's reads; `calls` counts each request. */
function fakeFetch(routes, calls = { counts: {} }) {
  calls.fetch = async (url, init) => {
    const path = String(url).split('?')[0]
    if (init?.method === 'POST') {
      calls.posts = [...(calls.posts ?? []), { path, body: JSON.parse(init.body) }]
      const handler = routes.submit ?? (() => ({ ok: true, status: 200, json: async () => ({ ok: true }) }))
      return handler()
    }
    calls.counts[path] = (calls.counts[path] ?? 0) + 1
    const handler = routes[path]
    if (handler === undefined) return { ok: false, status: 404, json: async () => ({}) }
    const value = handler(url)
    if (value === 404) return { ok: false, status: 404, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => value }
  }
  return calls
}

const flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setTimeout(resolve, 0)) }

/** Depth-first walk over the element tree. */
function* walk(node) {
  if (node === null || node === undefined || node === false || node === true) return
  if (Array.isArray(node)) { for (const child of node) yield* walk(child); return }
  if (typeof node !== 'object') return
  yield node
  for (const child of node.children ?? []) yield* walk(child)
}

const findAll = (tree, predicate) => [...walk(tree)].filter(predicate)
const byClass = (tree, name) => findAll(tree, node => typeof node.props?.className === 'string' && node.props.className.split(' ').includes(name))
const textOf = node => [...walk(node)]
  .filter(child => typeof child === 'object' && child !== null && child.type !== 'style')
  .flatMap(child => child.children ?? [])
  .filter(child => typeof child === 'string')
  .join('')
const buttonWith = (tree, label) => findAll(tree, node => node.type === 'button' && (node.children ?? []).some(child => String(child).includes(label)))[0]

// ---- the panel's data ------------------------------------------------------

const summary = {
  turn: 2, cwd: '/w', total: 2, added: 5, deleted: 2,
  files: [
    { path: 'drivers/a.c', display: 'drivers/a.c', added: 4, deleted: 1 },
    { path: 'drivers/a.h', display: 'drivers/a.h', added: 1, deleted: 1 },
  ],
}

const diff = {
  kind: 'text', path: 'drivers/a.c', display: 'drivers/a.c', before: true, after: true, coarse: false,
  hunks: [{ oldStart: 10, oldLines: 2, newStart: 10, newLines: 3, lines: [' ctx', '-old_lock();', '+new_lock();', '+more();'] }],
}

const gate = {
  turn: 2,
  gate: { turn: 2, step: '驱动层锁序改造', summary: '把 A→B 改成放锁后再调 B。', files: ['drivers/a.c'], notes: '重点看 mmap 路径。' },
  decided: null,
  changesSeq: 7,
}

const address = 'dsh-resource://changes-review/session/sess-1/7/2'
const calls = fakeFetch({
  '/api/changes.summary': () => summary,
  '/api/changes.diff': () => diff,
  '/api/step-review.state': () => gate,
})
globalThis.fetch = calls.fetch

// ---- boot the bundle and capture both contributions -----------------------

const exports = loadBundle()
const components = {}
const faces = {}
const sent = []
const ctx = {
  effect: (fn) => { const disposer = fn(); return () => { if (typeof disposer === 'function') disposer() } },
  on: () => () => {},
  get: (name) => (name === 'sessions'
    ? { scope: () => ({ get: () => ({ send: async (text) => { sent.push(text) } }) }) }
    : undefined),
  slots: {
    inject: (_name, factory) => { factory(); return () => {} },
    register: (options, component) => {
      components[options.name] = component
      if (typeof options.inject === 'function') faces[options.name] = options.inject()
      return () => {}
    },
  },
  sidebarRightTabs: { register: () => () => {} },
}
exports.apply(ctx)
const Panel = components['sidebar.right.pane.tab']
const Pass = components['conversation.chat.turnTail']
if (typeof Panel !== 'function') throw new Error('review panel was not registered')
if (typeof Pass !== 'function') throw new Error('pass control was not registered')
console.log('OK  bundle registered a tab type, a panel body, and a pass control')

const submitted = []
const props = {
  sessionId: 'sess-1',
  useTabInfo: () => ({ tab: { id: 'tab-1', kind: 'changes-review', contentId: address, navigation: { params: { index: 0 } } } }),
  submitReview: async (request) => {
    submitted.push(request)
    // Mirror the host's options so the notice can be produced.
    const response = await fetch('/api/step-review.submit', { method: 'POST', body: JSON.stringify(request) })
    if (response.ok) return { kind: 'submitted' }
    const refusal = await response.json().catch(() => ({}))
    if (refusal?.code === 'no-gate') return { kind: 'message' }
    throw new Error(refusal?.message ?? `HTTP ${response.status}`)
  },
}

// ---- the diff panel -------------------------------------------------------

const app = mount(Panel, props)
await flush()

const tree = app.tree
if (byClass(tree, 'sr-gate-head').length !== 0) throw new Error('the panel must not draw a step banner')
if (byClass(tree, 'sr-gate-details').length !== 0) throw new Error('the panel must not draw the step write-up')
const picker = byClass(tree, 'sr-picker-button')[0]
if (picker === undefined) throw new Error('the panel must offer a file picker')
picker.props.onClick()
await flush()
const menuFiles = byClass(app.tree, 'sr-file')
if (menuFiles.length !== 2) throw new Error(`expected 2 files in the picker, saw ${menuFiles.length}`)
console.log('OK  panel opens on one file behind a picker:', menuFiles.map(button => button.props.title).join(', '))
if (byClass(app.tree, 'sr-split-row').length !== 0) throw new Error('unified is the default view')
byClass(app.tree, 'sr-file')[1].props.onClick()
await flush()
if (byClass(app.tree, 'sr-file').length !== 0) throw new Error('choosing a file must close the picker')
// Back to the first file, so the comment assertions address a known path.
byClass(app.tree, 'sr-picker-button')[0].props.onClick()
await flush()
byClass(app.tree, 'sr-file')[0].props.onClick()
await flush()
console.log('OK  the picker switches files and closes')
byClass(app.tree, 'sr-file').length
byClass(app.tree, 'sr-file')

// The layout switches, the way the shipped panel has them.
const toggle = (title) => byClass(app.tree, 'sr-tool').find(node => node.props.title === title)
const toSplit = toggle('分栏')
if (toSplit === undefined) throw new Error('no layout switch')
toSplit.props.onClick()
await flush()
const splitRows = byClass(app.tree, 'sr-split-row')
if (splitRows.length !== 3) throw new Error(`expected 3 paired rows, saw ${splitRows.length}`)
if (byClass(app.tree, 'sr-cell').length !== splitRows.length * 2) throw new Error('every paired row needs both sides')
const emptied = byClass(app.tree, 'sr-cell').filter(cell => cell.props['data-empty'] === 'true')
if (emptied.length !== 1) throw new Error(`expected one filler cell, saw ${emptied.length}`)
const signs = byClass(app.tree, 'sr-cell')
  .filter(cell => cell.props['data-empty'] !== 'true')
  .map(cell => cell.children.find(child => child?.props?.className === 'sr-sign')?.children?.[0] ?? '')
if (!signs.includes('+') || !signs.includes('-') || !signs.includes(' ')) {
  throw new Error(`side-by-side cells must keep their + / - / space markers: ${JSON.stringify(signs)}`)
}
if (toggle('用系统应用打开') === undefined) throw new Error('the header must offer the open-in-app control')
console.log('OK  side-by-side view pairs', byClass(app.tree, 'sr-split-row').length, 'rows')
const back = toggle('分栏')
back.props.onClick()
await flush()
const wrapToggle = toggle('换行')
wrapToggle.props.onClick()
await flush()
if (byClass(app.tree, 'sr-body')[0].props['data-wrap'] !== 'true') throw new Error('wrap switch did not reach the body')
wrapToggle.props.onClick()
await flush()

const lines = byClass(app.tree, 'sr-line')
if (lines.length !== 4) throw new Error(`expected 4 diff lines, saw ${lines.length}`)
if (byClass(tree, 'sr-gutter').length !== 4) throw new Error('missing per-line comment gutters')
console.log('OK  diff drew', lines.length, 'lines with a gutter on each')

lines.find(node => node.props['data-kind'] === 'add').children[0].props.onClick()
await flush()
const textarea = findAll(app.tree, node => node.type === 'textarea')[0]
if (textarea === undefined) throw new Error('comment composer did not open')
textarea.props.onChange({ target: { value: '这里应该用 mutex 而不是 spinlock' } })
await flush()
if (byClass(app.tree, 'sr-composer').length === 0) {
  console.log('DEBUG classes:', [...new Set([...walk(app.tree)].map(node => node.props?.className).filter(Boolean))].join(' | '))
  throw new Error('composer did not appear')
}
buttonWith(app.tree, '保存').props.onClick()
await flush()
const comment = byClass(app.tree, 'sr-comment')[0]
if (comment === undefined) throw new Error('comment block missing after save')
console.log('OK  line comment saved:', textOf(comment))

// ---- sending the review ---------------------------------------------------

const sendButton = () => buttonWith(app.tree, '发送审阅意见')
if (sendButton().props.disabled === true) throw new Error('send must be enabled with one comment')
sendButton().props.onClick()
await flush()
if (submitted.length !== 1) throw new Error(`send was not delivered (${submitted.length})`)
const delivered = submitted[0]
if (delivered.decision !== 'comment' || delivered.turn !== 2) throw new Error(`unexpected payload ${JSON.stringify(delivered)}`)
const anchor = delivered.comments[0]
if (anchor.path !== 'drivers/a.c' || anchor.line !== 11 || anchor.side !== 'new') {
  throw new Error(`comment anchored wrong: ${JSON.stringify(anchor)}`)
}
const posted = calls.posts.at(-1)
if (posted.body.turn !== 2) throw new Error(`the request must carry its turn: ${JSON.stringify(posted.body)}`)
if (byClass(app.tree, 'sr-notice').length === 0) throw new Error('a sent review must confirm itself')
console.log('OK  review sent:', delivered.decision, JSON.stringify(anchor))
console.log('OK  notice:', textOf(byClass(app.tree, 'sr-notice')[0]))

// ---- the pass control -----------------------------------------------------

const opened = []
const passProps = {
  sessionId: 'sess-1',
  turn: { turn: 2 },
  submitReview: props.submitReview,
}
const pass = mount(Pass, passProps)
await flush()
const passTree = pass.tree
if (passTree === null) throw new Error('pass control rendered nothing for a gated turn')
if (buttonWith(passTree, '发送审阅意见') !== undefined) throw new Error('pass control must not offer review entry points')
const passButton = buttonWith(passTree, '通过')
if (passButton === undefined) throw new Error('pass control has no pass button')
console.log('OK  pass control is one button:', textOf(passTree))

passButton.props.onClick()
await flush()
const approved = submitted.at(-1)
if (approved?.decision !== 'approve' || approved.turn !== 2) throw new Error(`pass payload wrong: ${JSON.stringify(approved)}`)
const settled = buttonWith(pass.tree ?? { children: [] }, '已通过')
if (settled === undefined) throw new Error('a settled pass must say so')
if (settled.props.disabled !== true) throw new Error('a settled pass must be disabled')
console.log('OK  pass approved the step and settled')

const other = mount(Pass, { ...passProps, turn: { turn: 9 } })
await flush()
if (other.tree !== null) throw new Error('pass control must render nothing for an unrelated turn')
console.log('OK  an unrelated turn shows no pass control')

// A step that edited no files only paused: its control reads "continue".
globalThis.fetch = fakeFetch({
  '/api/step-review.state': () => ({
    turn: 2,
    gate: { turn: 2, step: '装工具', summary: '', files: [], reviewNeeded: false },
    decided: null,
    changesSeq: 7,
  }),
}).fetch
const pausedApp = mount(Pass, passProps)
await flush()
const resumeButton = buttonWith(pausedApp.tree ?? { children: [] }, '继续')
if (resumeButton === undefined) throw new Error('a pause-only step must offer 继续')
if (buttonWith(pausedApp.tree, '通过') !== undefined) throw new Error('a pause-only step must not ask for 通过')
console.log('OK  a pause-only step offers 继续 instead of 通过')

// ---- the submit channel's refusals ---------------------------------------

const submitFace = faces['sidebar.right.pane.tab'].submitReview
const reply = (code) => ({ ok: false, status: 409, json: async () => ({ ok: false, code }) })
const route = (handler) => {
  // fakeFetch installs the router on `calls` and returns the same recorder.
  fakeFetch({ submit: handler }, calls)
  globalThis.fetch = calls.fetch
}
let threw = ''
route(() => reply('decided'))
threw = ''
await submitFace({ sessionId: 'sess-1', turn: 2, decision: 'comment', comments: [{ path: 'a.c', side: 'new', line: 3, text: 'x' }] })
  .catch((error) => { threw = error.message })
if (!threw.includes('已经提交')) throw new Error(`decided must throw: ${threw}`)

route(() => reply('stale'))
threw = ''
await submitFace({ sessionId: 'sess-1', turn: 2, decision: 'comment', comments: [{ path: 'a.c', side: 'new', line: 3, text: 'x' }] })
  .catch((error) => { threw = error.message })
if (!threw.includes('取代')) throw new Error(`stale must throw: ${threw}`)

route(() => reply('empty'))
threw = ''
await submitFace({ sessionId: 'sess-1', turn: 2, decision: 'comment', comments: [] }).catch((error) => { threw = error.message })
if (!threw.includes('还没有写')) throw new Error(`an empty review must be refused: ${threw}`)

route(() => reply('no-gate'))
threw = ''
await submitFace({ sessionId: 'sess-1', turn: 2, decision: 'approve', comments: [] }).catch((error) => { threw = error.message })
if (!threw.includes('不需要通过')) throw new Error(`approving without a gate must be refused: ${threw}`)
console.log('OK  duplicate, stale, empty, and gateless approvals are refused')

// A review of a turn with no waiting step is still accepted by the Host, which
// delivers it as the user's own next message.
route(() => ({ ok: true, status: 200, json: async () => ({ ok: true, mode: 'plain' }) }))
const plain = await submitFace({
  sessionId: 'sess-1', turn: 2, decision: 'comment',
  comments: [{ path: 'a.c', side: 'new', line: 3, text: '这条意见' }], note: '总体再看一下',
})
if (plain.kind !== 'submitted') throw new Error('a plain review must be acknowledged')
const plainPost = calls.posts.at(-1)
if (plainPost.body.comments[0].text !== '这条意见') throw new Error('the plain review lost its comment')
console.log('OK  a review with no waiting step is accepted as a plain message')

// ---- an unavailable comparison -------------------------------------------

calls.fetch = fakeFetch({
  '/api/changes.summary': () => 404,
  '/api/changes.diff': () => diff,
  '/api/step-review.state': () => gate,
}, calls).fetch
globalThis.fetch = calls.fetch
const missing = mount(Panel, props)
await flush()
const status = byClass(missing.tree, 'sr-status')[0]
if (status === undefined || !textOf(status).includes('不再提供')) throw new Error(`the missing state must explain itself: ${status === undefined ? 'none' : textOf(status)}`)
const retry = buttonWith(missing.tree, '重新读取')
if (retry === undefined) throw new Error('the missing state needs a retry control')
retry.props.onClick()
await flush()
console.log('OK  an unavailable comparison explains itself and retries')

console.log('\nALL PANEL CHECKS PASSED')
