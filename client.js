/**
 * Step-review: browser half.
 *
 * Replaces the shipped per-turn change review with a GitHub-style one: click a
 * line's gutter to write a comment on it, and submit the whole review as the
 * agent's next message. Because this tab type is registered in the `extension`
 * band under the shipped `changes-review` kind, every existing way into that
 * panel (the changed-files card, a re-opened tab) lands here, and unloading the
 * bundle restores the built-in panel unchanged.
 *
 * Reads only the shipped routes: `/api/changes.summary` and `/api/changes.diff`
 * for the turn's comparison, and this bundle's `/api/step-review.state` and
 * `/api/step-review.submit` for the review gate.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-step-review',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    /** This implementation's identity: the tab type id and the body's slot key. */
    const ID = '@local/dsh-step-review'
    /** The shipped tab kind this body stands in for. */
    const KIND = 'changes-review'
    /** Address prefix minted by the shipped changed-files card. */
    const ADDRESS_PREFIX = 'dsh-resource://changes-review/session/'
    /** Lines drawn per comparison, mirroring the shipped panel's budget. */
    const RENDER_LINE_BUDGET = 4000

    /** Visible copy. The panel is Chinese for this developer's working language. */
    const COPY = {
      title: '审阅',
      loading: '正在读取改动…',
      missing: 'Host 不再提供这一轮的改动（会话重新加载后只保留最新一轮）。',
      failed: '读取改动失败。',
      noFiles: '这一轮没有文件改动，可以在下方「总体说明」里写意见，或直接通过。',
      retry: '重新读取',
      binary: '二进制文件，无法显示差异。',
      oversized: '文件过大，无法显示差异。',
      created: '新增文件',
      deleted: '删除文件',
      unchanged: '内容未变化',
      coarse: '差异过大，已按整块替换显示。',
      truncated: '改动过多，仅显示前一部分。',
      noComments: '还没有意见',
      commentPlaceholder: '写出这一行的问题或建议，Ctrl+Enter 保存',
      save: '保存',
      edit: '编辑',
      cancel: '取消',
      remove: '删除',
      pass: '通过',
      passTitle: '通过这一步，AI 继续下一步',
      passed: '已通过',
      resume: '继续',
      resumeTitle: '本步没有文件改动，点一下继续下一步',
      resumed: '已继续',
      submit: '发送审阅意见',
      submitting: '提交中…',
      submitted: '已发送，AI 会逐条回应。',
      submitFailed: '提交失败：',
      commentCount: '{count} 条意见',
      addComment: '在这一行添加意见',
      notePlaceholder: '整份改动的总体说明、疑问或要求（可留空）',
      split: '分栏',
      unifiedView: '单栏',
      wrap: '换行',
      chooseFile: '选择文件',
      openInApp: '用系统应用打开',
      openFailed: '打开失败：',
    }

    /** One message from the copy table with simple `{name}` interpolation. */
    function text(key, values) {
      const template = COPY[key] ?? key
      if (values === undefined) return template
      return template.replace(/\{(\w+)\}/g, (_all, name) => String(values[name] ?? ''))
    }

    /** Read the coordinates back out of a `changes-review` address. */
    function parseAddress(address) {
      if (typeof address !== 'string' || !address.startsWith(ADDRESS_PREFIX)) return undefined
      const parts = address.slice(ADDRESS_PREFIX.length).split('/')
      if (parts.length !== 3) return undefined
      const [rawId, rawSeq, rawTurn] = parts
      if (rawId === '' || !/^\d+$/.test(rawSeq) || !/^[1-9]\d*$/.test(rawTurn)) return undefined
      // A malformed percent sequence is not an address the shipped card minted.
      try {
        return { sessionId: decodeURIComponent(rawId), seq: Number(rawSeq), turn: Number(rawTurn) }
      } catch {
        return undefined
      }
    }

    /** One drawn line of a hunk, numbered on each side like the shipped panel. */
    function hunkRows(hunk) {
      let oldNo = hunk.oldStart
      let newNo = hunk.newStart
      return hunk.lines.map((line) => {
        const body = line.slice(1)
        if (line[0] === '+') return { kind: 'add', old: undefined, new: newNo++, text: body }
        if (line[0] === '-') return { kind: 'del', old: oldNo++, new: undefined, text: body }
        return { kind: 'context', old: oldNo++, new: newNo++, text: body }
      })
    }

    /** The hunk header line a unified diff shows. */
    function hunkHeader(hunk) {
      return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`
    }

    /**
     * Pair a hunk's lines for the side-by-side view: each run of deletions is
     * aligned with the run of additions that follows it, and context lines sit
     * on both sides.
     */
    function splitRows(hunk) {
      const rows = []
      let dels = []
      let adds = []
      const flush = () => {
        for (let at = 0; at < Math.max(dels.length, adds.length); at += 1) {
          rows.push({ left: dels[at], right: adds[at] })
        }
        dels = []
        adds = []
      }
      for (const row of hunkRows(hunk)) {
        if (row.kind === 'del') dels.push({ no: row.old, text: row.text, kind: 'del' })
        else if (row.kind === 'add') adds.push({ no: row.new, text: row.text, kind: 'add' })
        else {
          flush()
          rows.push({
            left: { no: row.old, text: row.text, kind: 'context' },
            right: { no: row.new, text: row.text, kind: 'context' },
          })
        }
      }
      flush()
      return rows
    }

    /** Keep the whole comparison within the render budget. */
    function budgetedHunks(hunks) {
      let budget = RENDER_LINE_BUDGET
      const kept = []
      let truncated = false
      for (const hunk of hunks) {
        if (budget <= 0) {
          truncated = true
          break
        }
        const lines = hunk.lines.length <= budget ? hunk.lines : hunk.lines.slice(0, budget)
        if (lines !== hunk.lines) truncated = true
        kept.push({ ...hunk, lines })
        budget -= lines.length
      }
      return { hunks: kept, truncated: truncated || kept.length < hunks.length }
    }

    /** The one fact worth stating above a text comparison, when there is one. */
    function noteOf(diff) {
      if (!diff.before) return 'created'
      if (!diff.after) return 'deleted'
      if (diff.hunks.length === 0) return 'unchanged'
      return undefined
    }

    /** The field a comment on this row is anchored to. */
    function anchorOf(row) {
      return row.kind === 'del'
        ? { side: 'old', line: row.old }
        : { side: 'new', line: row.new }
    }

    /** Stable key of one comment: its file index, side, and line. */
    function commentKey(index, side, line) {
      return `${index}:${side}:${line}`
    }

    /** Where one tab's unfinished review survives a reload. */
    const STORE_PREFIX = 'step-review.v1:'

    /** Read the unfinished review one address kept, if the page may store it. */
    function readStoredReview(address) {
      if (typeof localStorage === 'undefined' || typeof address !== 'string') return undefined
      try {
        const raw = localStorage.getItem(STORE_PREFIX + address)
        if (raw === null) return undefined
        const value = JSON.parse(raw)
        if (typeof value !== 'object' || value === null) return undefined
        return {
          comments: typeof value.comments === 'object' && value.comments !== null ? value.comments : {},
          note: typeof value.note === 'string' ? value.note : '',
        }
      } catch {
        return undefined
      }
    }

    /** Keep this review across a reload, a closed tab, or a session switch. */
    function writeStoredReview(address, review) {
      if (typeof localStorage === 'undefined' || typeof address !== 'string') return
      try {
        localStorage.setItem(STORE_PREFIX + address, JSON.stringify(review))
      } catch {
        // A full or blocked store only loses the convenience, never the review
        // in progress.
      }
    }

    /** One GET returning JSON, or the `'missing'` sentinel for a route that no longer serves it. */
    async function readJson(url, signal) {
      try {
        const response = await fetch(url, { signal })
        if (response.status === 404) return 'missing'
        if (!response.ok) return 'error'
        return await response.json()
      } catch (error) {
        if (error?.name === 'AbortError') return 'error'
        return 'error'
      }
    }

    /** Styles for every element this panel draws; tokens keep it beside shipped surfaces. */
    const STYLE = `
      .sr-root { display: flex; flex-direction: column; height: 100%; min-height: 0; font-size: inherit; color: var(--dsw-alias-label-primary); }
      .sr-hint { flex: 0 0 auto; padding: 6px 16px; color: var(--dsw-alias-label-tertiary); border-bottom: 0.5px solid var(--dsw-alias-border-l3); }
      .sr-files { flex: 0 0 auto; display: flex; gap: 6px; overflow-x: auto; padding: 8px 12px; border-bottom: 0.5px solid var(--dsw-alias-border-l3); }
      .sr-file { flex: none; display: flex; align-items: center; gap: 6px; max-width: 320px; padding: 3px 8px; border-radius: 6px; cursor: pointer; border: 0.5px solid var(--dsw-alias-border-l3); background: transparent; color: inherit; font: inherit; }
      .sr-file[aria-pressed="true"] { background: var(--dsw-alias-interactive-bg-hover); border-color: var(--dsw-alias-border-l2); }
      .sr-file-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
      .sr-file-add { color: var(--dsw-alias-file-diff-added-marker); }
      .sr-file-del { color: var(--dsw-alias-file-diff-deleted-marker); }
      .sr-body { flex: 1 1 auto; display: grid; grid-template-columns: minmax(max-content, 100%); align-content: start; min-height: 0; overflow: auto; padding: 8px 0 16px; }
      .sr-hunk-head { padding: 4px 16px; color: var(--dsw-alias-label-tertiary); white-space: pre; font-family: var(--ds-font-family-code, ui-monospace, monospace); font-size: var(--dsw-font-markdown-code-block-font-size, 11px); }
      .sr-line { display: grid; grid-template-columns: 1.6em 3.5em 3.5em 1.2em minmax(0, 1fr); box-sizing: border-box; min-width: 100%; width: max-content; min-height: 22px; align-items: stretch; font-family: var(--ds-font-family-code, ui-monospace, monospace); font-size: var(--dsw-font-markdown-code-block-font-size, 11px); line-height: 22px; }
      .sr-line[data-kind="add"] { background: var(--dsw-alias-file-diff-added-bg); }
      .sr-line[data-kind="del"] { background: var(--dsw-alias-file-diff-deleted-bg); }
      .sr-number { text-align: right; padding-right: 8px; color: var(--dsw-alias-label-tertiary); user-select: none; }
      .sr-sign { text-align: center; color: var(--dsw-alias-label-tertiary); user-select: none; }
      .sr-text { white-space: pre; padding-right: 12px; }
      .sr-line[data-kind="context"] .sr-text { color: var(--dsw-alias-label-secondary); }
      .sr-gutter { border: 0; background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; opacity: 0; font: inherit; line-height: inherit; padding: 0; }
      .sr-line:hover .sr-gutter, .sr-gutter:focus-visible { opacity: 1; }
      .sr-gutter:hover { color: var(--dsw-alias-label-primary); }
      .sr-comment { margin: 2px 12px 2px 8em; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: 6px; padding: 6px 8px; background: var(--dsw-alias-interactive-bg-hover); }
      .sr-comment-text { white-space: pre-wrap; }
      .sr-comment-actions { display: flex; gap: 8px; margin-top: 4px; }
      .sr-composer { margin: 2px 12px 4px 8em; display: flex; flex-direction: column; gap: 4px; }
      .sr-composer textarea { width: 100%; min-height: 56px; resize: vertical; font: inherit; padding: 6px; border-radius: 6px; border: 0.5px solid var(--dsw-alias-border-l3); background: transparent; color: inherit; }
      .sr-note { flex: 0 0 auto; display: flex; flex-direction: column; gap: 4px; padding: 8px 12px; border-top: 0.5px solid var(--dsw-alias-border-l3); }
      .sr-note textarea { width: 100%; min-height: 48px; resize: vertical; font: inherit; padding: 6px; border-radius: 6px; border: 0.5px solid var(--dsw-alias-border-l3); background: transparent; color: inherit; }
      .sr-button { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 28px; padding: 0 10px; border: none; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; }
      .sr-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
      .sr-button:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active); }
      .sr-button:disabled { cursor: not-allowed; opacity: 0.4; }
      .sr-button[data-variant="primary"] { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
      .sr-button[data-variant="primary"]:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
      .sr-button[data-variant="outline"] { box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsw-alias-border-l3); }
      .sr-button[data-variant="outline"]:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
      .sr-link { border: 0; background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; padding: 0; font: inherit; text-decoration: underline; }
      .sr-status { padding: 12px; color: var(--dsw-alias-label-tertiary); }
      .sr-footer { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; padding: 6px 8px 6px 12px; border-top: 0.5px solid var(--dsw-alias-border-l3); }
      .sr-footer-count { flex: 1; color: var(--dsw-alias-label-tertiary); }
      .sr-footer .sr-button { height: 28px; }
      .sr-notice { flex: 0 0 auto; padding: 0 12px 8px; color: var(--dsw-alias-label-secondary); }
      .sr-pass { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: -6px; }
      .sr-pass-notice { color: var(--dsw-alias-label-tertiary); }

      /* Chrome that mirrors the shipped review tab: one file at a time behind a
         picker, plus the layout switches, instead of a row of file chips. */
      .sr-header { flex: 0 0 auto; display: flex; gap: 6px; align-items: center; box-sizing: border-box; height: 38px; padding: 0 6px 0 8px; border-bottom: 0.5px solid var(--dsw-alias-border-l3); }
      .sr-picker { position: relative; flex: 0 1 auto; min-width: 0; }
      .sr-picker-button { display: inline-flex; gap: 4px; align-items: center; box-sizing: border-box; max-width: 100%; height: 28px; padding: 0 6px 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary); cursor: pointer; font: inherit; font-size: 12px; line-height: 20px; }
      .sr-picker-button[aria-expanded="true"], .sr-picker-button:hover { background: var(--dsw-alias-interactive-bg-hover); }
      .sr-picker-path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left; }
      .sr-picker-chevron { flex: none; display: block; }
      .sr-menu { position: absolute; top: 32px; left: 0; z-index: 40; min-width: 20em; max-width: 70vw; max-height: 50vh; overflow: auto; padding: 4px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-base, Canvas); box-shadow: var(--dsw-shadow-lv3, 0 8px 24px rgb(0 0 0 / 18%)); }
      .sr-tools { flex: none; display: inline-flex; gap: 2px; align-items: center; margin-left: auto; }
      .sr-tool { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 6px; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
      .sr-tool svg { width: 15px; height: 15px; display: block; }
      .sr-tool[aria-pressed="true"] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
      .sr-tool:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
      .sr-tool:disabled { opacity: 0.45; cursor: default; }
      .sr-counts { margin-right: auto; }
      .sr-row-wrap { min-width: 100%; }
      .sr-body[data-view="split"] { grid-template-columns: minmax(0, 100%); }
      .sr-split-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); box-sizing: border-box; min-width: 100%; }
      .sr-cell { display: grid; grid-template-columns: 1.6em 3.5em 1.2em minmax(0, 1fr); box-sizing: border-box; min-width: 0; min-height: 22px; line-height: 22px; font-family: var(--ds-font-family-code, ui-monospace, monospace); font-size: var(--dsw-font-markdown-code-block-font-size, 11px); }
      .sr-cell + .sr-cell { border-left: 0.5px solid var(--dsw-alias-border-l3); }
      .sr-cell[data-kind="add"] { background: var(--dsw-alias-file-diff-added-bg); }
      .sr-cell[data-kind="del"] { background: var(--dsw-alias-file-diff-deleted-bg); }
      .sr-cell[data-empty="true"] { background: color-mix(in srgb, var(--dsw-alias-interactive-bg-hover) 50%, transparent); }
      .sr-line[data-kind="add"] .sr-number, .sr-cell[data-kind="add"] .sr-number { background: var(--dsw-alias-file-diff-added-gutter); color: var(--dsw-alias-file-diff-added-marker); }
      .sr-line[data-kind="del"] .sr-number, .sr-cell[data-kind="del"] .sr-number { background: var(--dsw-alias-file-diff-deleted-gutter); color: var(--dsw-alias-file-diff-deleted-marker); }
      .sr-line[data-kind="add"] .sr-sign, .sr-cell[data-kind="add"] .sr-sign { color: var(--dsw-alias-file-diff-added-marker); }
      .sr-line[data-kind="del"] .sr-sign, .sr-cell[data-kind="del"] .sr-sign { color: var(--dsw-alias-file-diff-deleted-marker); }
      .sr-line[data-kind="add"] .sr-gutter, .sr-cell[data-kind="add"] .sr-gutter { box-shadow: inset 2px 0 0 var(--dsw-alias-file-diff-added-marker); }
      .sr-line[data-kind="del"] .sr-gutter, .sr-cell[data-kind="del"] .sr-gutter { box-shadow: inset 2px 0 0 var(--dsw-alias-file-diff-deleted-marker); }
      .sr-body[data-wrap] .sr-text { white-space: pre-wrap; overflow-wrap: anywhere; }
      /* Side-by-side has no column scroll of its own, so long lines wrap instead
         of being clipped: a silently cut line is worse than a tall one. */
      .sr-body[data-view="split"] .sr-text { white-space: pre-wrap; overflow-wrap: anywhere; }
      .sr-thread { display: block; min-width: 100%; }
    `

    /** The review panel body, mounted for one tab of the replaced kind. */
    function ReviewPanel(props) {
      const tabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo() : undefined
      const address = tabInfo?.tab?.contentId
      const coordinates = useMemo(() => parseAddress(address), [address])
      const sessionId = coordinates?.sessionId ?? props.sessionId
      const seq = coordinates?.seq
      const turn = coordinates?.turn
      const params = tabInfo?.tab?.navigation?.params
      const initialIndex = Number.isSafeInteger(params?.index) ? params.index : 0
      // A navigation to an already-open tab raises the revision, not the params.
      const revision = tabInfo?.tab?.navigation?.revision ?? 0

      const [summary, setSummary] = useState(undefined)
      // The comparison sequence actually in use: the address's, or the newest one
      // the Host still serves after a Session was reloaded.
      const [liveSeq, setLiveSeq] = useState(seq)
      const [index, setIndex] = useState(initialIndex)
      const [diffs, setDiffs] = useState({})
      const [gateState, setGateState] = useState(undefined)
      const [attempt, setAttempt] = useState(0)
      const stored = useMemo(() => readStoredReview(address) ?? { comments: {}, note: '' }, [address])
      const [comments, setComments] = useState(stored.comments)
      const [editing, setEditing] = useState(undefined)
      const [draft, setDraft] = useState('')
      const [note, setNote] = useState(stored.note)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(undefined)
      const [view, setView] = useState('unified')
      const [wrap, setWrap] = useState(false)
      const [menuOpen, setMenuOpen] = useState(false)
      const mounted = useRef(true)
      const requested = useRef(new Set())
      const lastRevision = useRef(revision)

      useEffect(() => () => { mounted.current = false }, [])

      // The file menu closes on Escape or a click anywhere else.
      useEffect(() => {
        if (!menuOpen) return undefined
        if (typeof document === 'undefined') return undefined
        const close = () => setMenuOpen(false)
        const onKey = (event) => { if (event.key === 'Escape') setMenuOpen(false) }
        const timer = setTimeout(() => {
          document.addEventListener('click', close)
          document.addEventListener('keydown', onKey)
        }, 0)
        return () => {
          clearTimeout(timer)
          document.removeEventListener('click', close)
          document.removeEventListener('keydown', onKey)
        }
      }, [menuOpen])

      // Keep the unfinished review for this tab across reloads.
      useEffect(() => {
        writeStoredReview(address, { comments, note })
      }, [address, comments, note])

      // The turn's file list.
      useEffect(() => {
        if (sessionId === undefined || seq === undefined) return undefined
        const signal = new AbortController()
        setSummary(undefined)
        const url = `/api/changes.summary?${new URLSearchParams({ sessionId, seq: String(liveSeq ?? seq) })}`
        void readJson(url, signal.signal).then((value) => {
          if (!signal.signal.aborted) setSummary(value)
        })
        return () => { signal.abort() }
      }, [sessionId, seq, liveSeq, attempt])

      // A reloaded Session serves only its newest comparison; when the addressed
      // one is gone, ask the Host which sequence it still has.
      useEffect(() => {
        if (summary !== 'missing' || typeof gateState !== 'object' || gateState === null) return
        const fresh = gateState.changesSeq
        if (Number.isSafeInteger(fresh) && fresh !== liveSeq) {
          setLiveSeq(fresh)
          requested.current.clear()
          setDiffs({})
        }
      }, [summary, gateState, liveSeq])

      // The gate this turn is waiting on, if any.
      useEffect(() => {
        if (sessionId === undefined) return undefined
        const signal = new AbortController()
        const url = `/api/step-review.state?${new URLSearchParams({ sessionId })}`
        void readJson(url, signal.signal).then((value) => {
          if (!signal.signal.aborted) setGateState(value)
        })
        return () => { signal.abort() }
      }, [sessionId])

      const files = Array.isArray(summary?.files) ? summary.files : []

      // Replay one "open this file" navigation on an already-open panel, the way
      // the shipped panel does.
      useEffect(() => {
        if (revision === lastRevision.current) return
        lastRevision.current = revision
        if (Number.isSafeInteger(params?.index)) setIndex(params.index)
      }, [revision, params])

      // Keep the selected index inside the served list.
      useEffect(() => {
        if (files.length > 0 && index >= files.length) setIndex(0)
      }, [files.length, index])

      // One comparison, read once per file.
      useEffect(() => {
        if (sessionId === undefined || seq === undefined || files.length === 0) return undefined
        if (requested.current.has(index)) return undefined
        requested.current.add(index)
        const signal = new AbortController()
        const url = `/api/changes.diff?${new URLSearchParams({
          sessionId, seq: String(liveSeq ?? seq), index: String(index),
        })}`
        void readJson(url, signal.signal).then((value) => {
          if (!signal.signal.aborted) setDiffs(state => ({ ...state, [index]: value }))
        })
        return () => { signal.abort() }
      }, [sessionId, seq, liveSeq, index, files.length])

      const diff = diffs[index]

      const commentList = useMemo(() => Object.entries(comments)
        .filter(([, value]) => typeof value === 'string' && value.trim() !== '')
        .map(([key, value]) => {
          const [at, side, line] = key.split(':')
          const target = files[Number(at)]
          return {
            path: target?.path ?? '',
            display: target?.display ?? target?.path ?? '',
            side,
            line: Number(line),
            text: value.trim(),
          }
        })
        .filter(comment => comment.path !== ''), [comments, files])

      const openComposer = useCallback((target) => {
        setEditing(commentKey(index, target.side, target.line))
        setDraft(comments[commentKey(index, target.side, target.line)] ?? '')
      }, [comments, index])

      const saveComment = useCallback(() => {
        if (editing === undefined) return
        const value = draft.trim()
        setComments((state) => {
          const next = { ...state }
          if (value === '') Reflect.deleteProperty(next, editing)
          else next[editing] = value
          return next
        })
        setEditing(undefined)
        setDraft('')
      }, [draft, editing])

      const removeComment = useCallback((key) => {
        setComments((state) => {
          const next = { ...state }
          Reflect.deleteProperty(next, key)
          return next
        })
      }, [])

      const submit = useCallback(async (decision) => {
        setBusy(true)
        setNotice(undefined)
        try {
          await props.submitReview({
            sessionId, turn, decision: 'comment',
            note: note.trim(),
            comments: commentList,
          })
          if (mounted.current) {
            setNotice(text('submitted'))
            setComments({})
          }
        } catch (error) {
          if (mounted.current) setNotice(`${text('submitFailed')}${error instanceof Error ? error.message : String(error)}`)
        } finally {
          if (mounted.current) setBusy(false)
        }
      }, [commentList, note, props, sessionId, turn])

      const openInApp = async () => {
        const target = liveSeq ?? seq
        if (sessionId === undefined || target === undefined) return
        try {
          await props.openChanged(sessionId, target, index)
        } catch (error) {
          if (mounted.current) {
            setNotice(`${text('openFailed')}${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }

      const children = [h('style', { key: 'style' }, STYLE)]

      if (summary === undefined) {
        children.push(h('div', { className: 'sr-status', key: 'status' }, text('loading')))
      } else if (summary === 'missing' || summary === 'error') {
        children.push(h('div', { className: 'sr-status', key: 'status' },
          text(summary === 'missing' ? 'missing' : 'failed'),
          ' ',
          h('button', {
            type: 'button', className: 'sr-link',
            onClick: () => { requested.current.clear(); setDiffs({}); setAttempt(value => value + 1) },
          }, text('retry'))))
      } else if (files.length === 0) {
        children.push(h('div', { className: 'sr-status', key: 'status' }, text('noFiles')))
      } else {
        children.push(renderHeader({
          files, index, menuOpen, setMenuOpen, setIndex, view, setView, wrap, setWrap, busy, onOpenInApp: openInApp,
        }))
        children.push(h('div', {
          className: 'sr-body', key: 'body',
          'data-view': view,
          ...(wrap ? { 'data-wrap': 'true' } : {}),
        }, renderDiff({
          diff, index, view, comments, editing, draft,
          onOpen: openComposer, onChangeDraft: setDraft, onSave: saveComment,
          onCancel: () => { setEditing(undefined); setDraft('') },
          onRemove: removeComment,
        })))
      }

      children.push(h('div', { className: 'sr-footer', key: 'footer' },
        h('span', { className: 'sr-footer-count' },
          commentList.length === 0 ? text('noComments') : text('commentCount', { count: commentList.length })),
        h('button', {
          type: 'button', className: 'sr-button', 'data-variant': 'primary',
          disabled: busy || (commentList.length === 0 && note.trim() === ''),
          onClick: () => { void submit('comment') },
        }, busy ? text('submitting') : text('submit'))))
      children.push(h('div', { className: 'sr-note', key: 'note' },
        h('textarea', {
          value: note,
          placeholder: text('notePlaceholder'),
          onChange: event => setNote(event.target.value),
        })))
      if (notice !== undefined) children.push(h('div', { className: 'sr-notice', key: 'notice' }, notice))

      return h('div', { className: 'sr-root' }, children)
    }

    /**
     * The single gesture that unblocks a reviewed step, drawn right under the
     * changed-files card of the turn that opened the gate. It reads the gate from
     * the Host, so a step with no file changes still gets its approval control.
     */
    function StepReviewPass(props) {
      const sessionId = props.sessionId
      const turnNumber = props.turn?.turn
      const [state, setState] = useState(undefined)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(undefined)

      useEffect(() => {
        if (sessionId === undefined) return undefined
        const signal = new AbortController()
        const url = `/api/step-review.state?${new URLSearchParams({ sessionId })}`
        void readJson(url, signal.signal).then((value) => {
          if (!signal.signal.aborted) setState(value)
        })
        return () => { signal.abort() }
      }, [sessionId])

      if (typeof state !== 'object' || state === null) return null
      const gate = state.gate
      if (gate === null || gate === undefined || gate.turn !== turnNumber) return null

      const decided = state.decided
      const approve = async () => {
        setBusy(true)
        try {
          await props.submitReview({ sessionId, turn: gate.turn, decision: 'approve', comments: [] })
          setNotice(text('submitted'))
          // The gate is answered: show the settled card instead of a live one.
          setState(current => ({ ...current, decided: 'approve' }))
        } catch (error) {
          setNotice(`${text('submitFailed')}${error instanceof Error ? error.message : String(error)}`)
        } finally {
          setBusy(false)
        }
      }

      // A step that edited no files only paused: the same control resumes it.
      const needsReview = gate.reviewNeeded !== false
      return h('div', { className: 'sr-pass' },
        h('style', null, STYLE),
        notice === undefined ? null : h('span', { className: 'sr-pass-notice' }, notice),
        h('button', {
          type: 'button', className: 'sr-button', 'data-variant': 'outline',
          title: text(needsReview ? 'passTitle' : 'resumeTitle'),
          disabled: busy || decided !== null,
          onClick: () => { void approve() },
        }, iconPass(), decided === null
          ? text(needsReview ? 'pass' : 'resume')
          : text(needsReview ? 'passed' : 'resumed')))
    }

    /** One small chevron for the file picker, drawn rather than imported. */
    function chevron(open) {
      return h('svg', {
        className: 'sr-picker-chevron', width: 12, height: 12, viewBox: '0 0 12 12',
        'aria-hidden': true, style: { transform: open ? 'rotate(180deg)' : 'none' },
      }, h('path', {
        d: 'M2.5 4.5 6 8l3.5-3.5', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.3,
        'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      }))
    }

    /** A small check for the pass control. */
    function iconPass() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true, fill: 'none',
        stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      }, h('path', { d: 'M3 8.5 6.5 12l6-8' }))
    }

    /** Side-by-side glyph: two panes with a divider. */
    function iconSplit() {
      return h('svg', { viewBox: '0 0 16 16', 'aria-hidden': true, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.3 },
        h('rect', { x: 1.5, y: 2.5, width: 13, height: 11, rx: 2 }),
        h('path', { d: 'M8 2.5v11' }))
    }

    /** Line-wrap glyph: a long line and a line that turns under. */
    function iconWrap() {
      return h('svg', {
        viewBox: '0 0 16 16', 'aria-hidden': true, fill: 'none', stroke: 'currentColor',
        'stroke-width': 1.3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      },
      h('path', { d: 'M2 4h12' }),
      h('path', { d: 'M2 8h8a2.5 2.5 0 0 1 0 5H7.5' }),
      h('path', { d: 'M9 11 7 13l2 2' }))
    }

    /** Open-in-application glyph: a box with an arrow leaving it. */
    function iconOpen() {
      return h('svg', {
        viewBox: '0 0 16 16', 'aria-hidden': true, fill: 'none', stroke: 'currentColor',
        'stroke-width': 1.3, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      },
      h('path', { d: 'M6.5 3H3.5A1.5 1.5 0 0 0 2 4.5v8A1.5 1.5 0 0 0 3.5 14h8a1.5 1.5 0 0 0 1.5-1.5V9.5' }),
      h('path', { d: 'M9.5 2H14v4.5M14 2 8 8' }))
    }

    /** The header the shipped panel has: one file behind a picker, plus layout switches. */
    function renderHeader(input) {
      const { files, index, menuOpen, setMenuOpen, setIndex, view, setView, wrap, setWrap, onOpenInApp, busy } = input
      const current = files[index] ?? files[0]
      return h('div', { className: 'sr-header', key: 'header' },
        h('div', { className: 'sr-picker', key: 'picker' },
          h('button', {
            type: 'button', className: 'sr-picker-button',
            'aria-expanded': menuOpen ? 'true' : 'false',
            title: current?.display ?? current?.path ?? text('chooseFile'),
            onClick: (event) => { event?.stopPropagation?.(); setMenuOpen(!menuOpen) },
          },
          h('span', { className: 'sr-picker-path' }, current?.display ?? current?.path ?? text('chooseFile')),
          h('span', { className: 'sr-counts' },
            current?.added > 0 ? h('span', { className: 'sr-file-add' }, `+${current.added}`) : null,
            current?.deleted > 0 ? h('span', { className: 'sr-file-del' }, `-${current.deleted}`) : null),
          chevron(menuOpen)),
          menuOpen
            ? h('div', { className: 'sr-menu', key: 'menu', onClick: event => event?.stopPropagation?.() },
              files.map((entry, at) => h('button', {
                key: `${at}:${entry.path}`,
                type: 'button',
                className: 'sr-file',
                'aria-current': at === index ? 'true' : 'false',
                title: entry.display ?? entry.path,
                onClick: () => { setIndex(at); setMenuOpen(false) },
              },
              h('span', { className: 'sr-file-path' }, entry.display ?? entry.path),
              h('span', { className: 'sr-counts' },
                entry.added > 0 ? h('span', { className: 'sr-file-add' }, `+${entry.added}`) : null,
                entry.deleted > 0 ? h('span', { className: 'sr-file-del' }, `-${entry.deleted}`) : null))))
            : null),
        h('span', { className: 'sr-tools', key: 'tools' },
          h('button', {
            type: 'button', className: 'sr-tool', title: text('split'),
            'aria-pressed': view === 'split' ? 'true' : 'false',
            onClick: () => setView(view === 'split' ? 'unified' : 'split'),
          }, iconSplit()),
          h('button', {
            type: 'button', className: 'sr-tool', title: text('wrap'),
            'aria-pressed': wrap ? 'true' : 'false',
            onClick: () => setWrap(!wrap),
          }, iconWrap()),
          h('button', {
            type: 'button', className: 'sr-tool', title: text('openInApp'),
            disabled: busy || onOpenInApp === undefined,
            onClick: () => { void onOpenInApp?.() },
          }, iconOpen())))
    }

    /** The comment block and composer one line owns, or nothing. */
    function lineThread(anchor, input) {
      const { index, comments, editing, draft, onOpen, onChangeDraft, onSave, onCancel, onRemove } = input
      const key = commentKey(index, anchor.side, anchor.line)
      const existing = comments[key]
      if (existing === undefined && editing !== key) return null
      return h('div', { className: 'sr-thread', key: `t${anchor.side}:${anchor.line}` },
        existing === undefined
          ? null
          : h('div', { className: 'sr-comment' },
            h('div', { className: 'sr-comment-text' }, existing),
            h('div', { className: 'sr-comment-actions' },
              h('button', { type: 'button', className: 'sr-link', onClick: () => { onOpen(anchor) } }, text('edit')),
              h('button', { type: 'button', className: 'sr-link', onClick: () => { onRemove(key) } }, text('remove')))),
        editing === key
          ? h('div', { className: 'sr-composer' },
            h('textarea', {
              value: draft,
              autoFocus: true,
              placeholder: text('commentPlaceholder'),
              onChange: event => onChangeDraft(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault()
                  onSave()
                }
                if (event.key === 'Escape') onCancel()
              },
            }),
            h('div', { className: 'sr-comment-actions' },
              h('button', { type: 'button', className: 'sr-button', 'data-variant': 'primary', onClick: onSave }, text('save')),
              h('button', { type: 'button', className: 'sr-button', onClick: onCancel }, text('cancel'))))
          : null)
    }

    /** One unified line: gutter, both numbers, sign, text. */
    function unifiedRow(row, at, input) {
      const anchor = anchorOf(row)
      return h('div', { className: 'sr-row-wrap', key: `u${at}:${anchor.side}:${anchor.line}` },
        h('div', { className: 'sr-line', 'data-kind': row.kind },
          h('button', {
            type: 'button', className: 'sr-gutter', title: text('addComment'),
            'aria-label': text('addComment'),
            onClick: () => { input.onOpen(anchor) },
          }, '+'),
          h('span', { className: 'sr-number' }, row.old === undefined ? '' : String(row.old)),
          h('span', { className: 'sr-number' }, row.new === undefined ? '' : String(row.new)),
          h('span', { className: 'sr-sign' }, row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '),
          h('span', { className: 'sr-text' }, row.text)),
        lineThread(anchor, input))
    }

    /** One side of a side-by-side row, or the empty filler the other side leaves. */
    function splitCell(cell, side, input) {
      if (cell === undefined) return h('span', { className: 'sr-cell', 'data-empty': 'true' })
      const anchor = { side, line: cell.no }
      return h('span', { className: 'sr-cell', 'data-kind': cell.kind },
        h('button', {
          type: 'button', className: 'sr-gutter', title: text('addComment'),
          'aria-label': text('addComment'),
          onClick: () => { input.onOpen(anchor) },
        }, '+'),
        h('span', { className: 'sr-number' }, String(cell.no)),
        h('span', { className: 'sr-sign' }, cell.kind === 'add' ? '+' : cell.kind === 'del' ? '-' : ' '),
        h('span', { className: 'sr-text' }, cell.text))
    }

    /** One paired line: the old side and the new side. */
    function splitRow(row, at, input) {
      const anchor = row.right !== undefined
        ? { side: 'new', line: row.right.no }
        : { side: 'old', line: row.left?.no }
      return h('div', { className: 'sr-row-wrap', key: `s${at}:${anchor.side}:${anchor.line}` },
        h('div', { className: 'sr-split-row' },
          splitCell(row.left, 'old', input),
          splitCell(row.right, 'new', input)),
        lineThread(anchor, input))
    }

    /** The comparison: hunks, line gutters, inline comments, and composers. */
    function renderDiff(input) {
      const { diff, view } = input
      if (diff === undefined || diff === 'loading') return h('div', { className: 'sr-status' }, text('loading'))
      if (diff === 'missing' || diff === 'error') return h('div', { className: 'sr-status' }, text(diff === 'missing' ? 'missing' : 'failed'))
      if (diff.kind === 'binary') return h('div', { className: 'sr-status' }, text('binary'))
      if (diff.kind === 'oversized') return h('div', { className: 'sr-status' }, text('oversized'))
      const note = noteOf(diff)
      const budget = budgetedHunks(diff.hunks)
      // A one-sided comparison reads better on one column even when split is asked for.
      const split = view === 'split' && diff.before && diff.after
      const out = []
      if (note !== undefined) out.push(h('p', { className: 'sr-hint', key: 'note' }, text(note)))
      if (diff.coarse) out.push(h('p', { className: 'sr-hint', key: 'coarse' }, text('coarse')))
      if (budget.truncated) out.push(h('p', { className: 'sr-hint', key: 'truncated' }, text('truncated')))
      budget.hunks.forEach((hunk, at) => {
        out.push(h('div', { className: 'sr-hunk-head', key: `h${at}` }, hunkHeader(hunk)))
        if (split) splitRows(hunk).forEach((row, position) => out.push(splitRow(row, position, input)))
        else hunkRows(hunk).forEach((row, position) => out.push(unifiedRow(row, position, input)))
      })
      return out
    }

    return {
      inject: ['slots', 'sidebarRightTabs'],
      /** Pure helpers, exposed so the panel's shape can be checked without a browser. */
      _reviewInternals: { parseAddress, hunkRows, splitRows, hunkHeader, budgetedHunks, noteOf, renderDiff },
      apply(ctx) {
        /** Submit one verdict through the gate route, falling back to a plain message. */
        async function submitReview(request) {
          const body = {
            sessionId: request.sessionId,
            turn: request.turn,
            decision: request.decision,
            ...(typeof request.note === 'string' && request.note !== '' ? { note: request.note } : {}),
            comments: (request.comments ?? []).map(comment => ({
              path: comment.path, side: comment.side, line: comment.line, text: comment.text,
            })),
          }
          const response = await fetch('/api/step-review.submit', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }).catch(() => undefined)
          if (response === undefined) throw new Error(text('submitFailed') + 'connection lost')
          if (response.ok) return { kind: 'submitted' }
          if (response.status !== 409) throw new Error(`HTTP ${response.status}`)
          // A 409 says why, so the reviewer reads the real reason.
          const refusal = await response.json().catch(() => ({}))
          if (refusal?.code === 'stale') throw new Error('这个步骤已经被新的步骤取代，请打开当前轮的审阅。')
          if (refusal?.code === 'decided') throw new Error('这一步的结论已经提交过了。')
          if (refusal?.code === 'empty') throw new Error('还没有写任何意见。')
          if (refusal?.code === 'no-gate') throw new Error('这一步已经不需要通过了。')
          throw new Error(refusal?.message ?? `HTTP ${response.status}`)
        }

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: ID,
          kind: KIND,
          patterns: [`${ADDRESS_PREFIX}**`],
          priority: 'extension',
          canOpen: address => parseAddress(address) !== undefined,
          title: (address) => {
            const coordinates = parseAddress(address)
            return coordinates === undefined ? text('title') : `${text('title')} · ${text('turn', { turn: String(coordinates.turn) })}`
          },
        }), 'step-review: tab type')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: ID,
          inject: () => ({
            submitReview,
            openChanged: async (sessionId, seq, index) => {
              // The shipped changed-file route opens the file in the Host desktop.
              const response = await fetch(`/api/changes.open?${new URLSearchParams({
                sessionId, seq: String(seq), index: String(index),
              })}`, { method: 'POST' })
              if (response.ok) return
              throw new Error(response.status === 409 ? '宿主桌面不可用' : `HTTP ${response.status}`)
            },
          }),
        }, ReviewPanel)), 'step-review: review panel')

        ctx.effect(() => ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: ID,
          // Last in the tail so the control sits directly under the changed-files card.
          order: 10,
          inject: () => ({ submitReview }),
        }, StepReviewPass)), 'step-review: pass control')
      },
    }
  },
})
