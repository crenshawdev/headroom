// The env var a tool writes its clear point to; unset while auto-clear is off.
export const ENV = 'HEADROOM_CLEAR_POINT'
export const MODES = ['off', 'pause', 'continue']
const PANE = 'headroom'
// how long a step parked for after a clear stays good: the clear lands in well under a second
const PARKED_MS = 60_000

// Only Cadence's commands run unattended. Anything can mark a safe point and get the clear, but a point a
// prompt-injected write planted could otherwise name any command, with whatever tools it pre-approves.
const RUNS_FOR = 'cadence'

// Module state: a reload or a settings change starts it over.
let nextPoint
let mode = 'off'
let clearAt = 20
let toastMs = 15_000
let armed
// the turn the person last typed over: that prompt joins the running turn and is answered after the safe point
let typedTurn
// the latest main-loop turn, so a queued /clear can tell whether anything ran since its safe point
let lastTurn

// Every toast stays up as long as the reminders do; the 4-second default is gone before you look.
function toast($, text) {
  $.ui.toast(text, { timeoutMs: toastMs })
}

// The clear-point file sits beside the transcript, so it's this session's and never the repo's.
export function clearPointPath(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.endsWith('.jsonl')) return undefined
  return transcriptPath.slice(0, -'.jsonl'.length) + '.clear-point.json'
}

// "/name args" to { command, args }; anything else is no command at all.
// Split first, then match the name alone: one regex over both halves is the slow kind Sonar flags.
export function parseNext(text) {
  if (typeof text !== 'string') return undefined
  const line = text.trim()
  if (/[\r\n]/.test(line)) return undefined
  const gap = line.search(/[ \t]/)
  const head = gap === -1 ? line : line.slice(0, gap)
  if (!/^\/[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?$/.test(head)) return undefined
  return { command: head.slice(1), args: gap === -1 ? '' : line.slice(gap).trim() }
}

// What a clear point earns: a clear once the fill reaches clearAt, and in continue mode the next step either way.
export function decide({ mode, clearAt, percent, hasNext }) {
  if (mode !== 'pause' && mode !== 'continue') return { clear: false, run: false }
  return {
    clear: typeof percent === 'number' && percent >= clearAt,
    run: mode === 'continue' && hasNext,
  }
}

async function removeIfThere($, path) {
  if (await $.fs.exists(path)) await $.fs.remove(path)
}

// Points the env var at this session's file, or clears it when auto-clear is off; /clear brings a new session id.
// Turned off mid-turn, a tool may still have written this session's file, so off sweeps it too.
async function arm($) {
  const old = armed
  const mine = clearPointPath((await $.session.info()).transcriptPath)
  armed = mode === 'off' ? undefined : mine
  for (const path of new Set([old, mode === 'off' ? mine : undefined])) {
    if (path && path !== armed) await removeIfThere($, path).catch(() => {})
  }
  // the name stays a literal: validate reads it off the call
  await $.env.set('HEADROOM_CLEAR_POINT', armed)
}

// The store is one file every session shares, so what this process parks goes under its own key.
// session.start mints it: a reload and a /clear keep it, and a claude this one starts mints its own.
async function mintToken($) {
  await $.env.set('HEADROOM_PROCESS', Math.random().toString(36).slice(2) + (await $.clock.now()).toString(36))
}

async function parkKey($) {
  if (!(await $.env.get('HEADROOM_PROCESS'))) await mintToken($)
  return `clear:${await $.env.get('HEADROOM_PROCESS')}`
}

// A plain object or nothing: a file a person or a script wrote can hold anything.
async function readClearPoint($, path) {
  if (!(await $.fs.exists(path))) return undefined
  const text = await $.fs.read(path)
  await $.fs.remove(path)
  try {
    const point = JSON.parse(text)
    return point && typeof point === 'object' ? point : {}
  } catch {
    return {}
  }
}

const label = next => `/${next.command}${next.args ? ' ' + next.args : ''}`

// Checked before anything is cleared, so a toast never promises a step that won't run.
async function mayRun($, next) {
  const known = (await $.command.list()).find(c => c.name === next.command)
  // the engine names the plugin when it knows, maybe with its marketplace; when it doesn't, the namespace does
  const owner = (known?.plugin ?? known?.name.split(':')[0])?.split('@')[0]
  if (known?.source === 'plugin' && owner === RUNS_FOR) return true
  toast($, `Headroom won't run ${label(next)} for you: only Cadence's commands run after a safe point.`)
  return false
}

// `turn` is the safe point's turn; `typed` says the person wrote during it.
async function atClearPoint($, point, { turn, typed }) {
  const named = parseNext(point.next)
  // pause never runs anything, so only continue asks whether the command may run
  const runnable = mode === 'continue' && named !== undefined && (await mayRun($, named))
  const { percent } = (await $.session.usage()).context
  const { clear, run } = decide({ mode, clearAt, percent, hasNext: runnable })
  if (!clear && !run) return
  // what you wrote during the step is answered after the safe point, and only this conversation holds it
  if (typed) {
    toast($, `You wrote during this step, so Headroom left it to you.${named ? ` Next: ${label(named)}` : ''}`)
    return
  }

  if (clear) {
    // what comes after waits in the store for the new session's start, so a reload mid-clear can't drop it
    const key = await parkKey($)
    await $.store.set(key, { next: named, run, percent, turn, at: await $.clock.now() })
    try {
      await $.command.run({ command: 'clear' })
    } catch (err) {
      await $.store.delete(key).catch(() => {})
      throw err
    }
  } else if (run) {
    await $.command.run(named)
  }
}

// After Headroom's own /clear in this process: say what happened, and in continue mode run the parked step.
async function afterClear($) {
  const key = await parkKey($)
  const parked = await $.store.get(key)
  if (!parked) return
  await $.store.delete(key)
  const next = parked.next && typeof parked.next.command === 'string' ? parked.next : undefined
  const fresh = (await $.clock.now()) - (parked.at ?? 0) < PARKED_MS
  if (!fresh) {
    toast($, `Headroom's clear ran late, so it started nothing.${next ? ` Next: ${label(next)}` : ''}`)
    return
  }
  if (parked.run && next) {
    toast($, `Cleared at ${parked.percent}%: running ${label(next)}.`)
    await $.command.run(next)
  } else {
    toast($, `Cleared at ${parked.percent}%.${next ? ` Next: ${label(next)}` : ''}`)
  }
}


// What /config shows for each of Headroom's settings, keyed by field.
async function settings($) {
  const rows = await $.config.list()
  return Object.fromEntries(rows.filter(r => r.key.startsWith('headroom.')).map(r => [r.key.slice('headroom.'.length), r.value]))
}

// A whole number in range, or a toast saying why not.
async function setNumber($, field, text, min, max) {
  const n = Number(text)
  if (!Number.isInteger(n) || n < min || n > max) {
    toast($, `${field} takes a whole number from ${min} to ${max}.`)
    return
  }
  const { deny } = await $.config.set({ key: `headroom.${field}`, value: n })
  if (deny) toast($, `Headroom couldn't save ${field}: ${deny}`)
}

async function drawPanel($, e) {
  const { Box, Text, Select, Input } = $.ui.resolve(e)
  const s = await settings($)
  const { percent } = (await $.session.usage()).context
  // No value prop: a drawn value replaces what's typed, and the pane redraws while Claude works.
  const number = (field, label, min, max) => Input({
    key: field,
    label,
    placeholder: `now ${s[field] ?? 'unset'} · ${min} to ${max}`,
    submitLabel: 'Save',
    onSubmit: v => { setNumber($, field, v.trim(), min, max).catch(() => {}) },
  })

  return Box({
    flexDirection: 'column',
    rowGap: 1,
    children: [
      Text({ children: [`Context now: ${typeof percent === 'number' ? percent + '%' : 'no reading yet'}`] }),
      // nobody guesses Tab in a terminal pane, so say it up top
      Text({ dimColor: true, children: ['Tab: next setting · ↑↓ then Enter: pick a mode · type a number, then Enter: save · Esc: close'] }),
      Select({
        key: 'autoClear',
        label: 'Auto-clear at a safe point',
        value: MODES.includes(s.autoClear) ? s.autoClear : 'off',
        options: [
          { value: 'off', label: 'Off: reminders only' },
          { value: 'pause', label: 'Pause: clear past the clear point, then wait for you' },
          { value: 'continue', label: 'Continue: clear past the clear point, then run the next step' },
        ],
        onSelect: v => {
          $.config.set({ key: 'headroom.autoClear', value: v })
            .then(({ deny }) => { if (deny) toast($, `Headroom couldn't save autoClear: ${deny}`) }, () => {})
        },
      }),
      number('clearAt', 'Clear point %', 1, 100),
      number('firstPoint', 'First reminder %', 1, 100),
      number('step', 'Reminder step', 1, 100),
      number('toastSeconds', 'Toast seconds', 1, 300),
    ],
  })
}

export function register(on, options) {
  // Next fill that earns a reminder; plain variable so a reload starts over.
  nextPoint = options.firstPoint
  mode = MODES.includes(options.autoClear) ? options.autoClear : 'off'
  clearAt = options.clearAt ?? 20
  toastMs = (options.toastSeconds ?? 15) * 1000
  armed = undefined
  typedTurn = undefined
  lastTurn = undefined

  on('session.measure', ($, e, next) => {
    const percent = e.context.percent

    if (typeof percent === 'number') {
      if (percent >= nextPoint) {
        $.ui.toast(`Context is ${percent}% full. Consider /clear to start fresh.`, {
          timeoutMs: options.toastSeconds * 1000,
        })
        nextPoint = percent + options.step
      } else if (percent < options.firstPoint) {
        // Under the first point means a /clear happened; start over.
        nextPoint = options.firstPoint
      }
    }

    return next(e)
  })

  on('session.start', async ($, e, next) => {
    await mintToken($).catch(() => {})
    await arm($).catch(() => {})
    await $.command.register({ name: PANE, description: 'Headroom settings: reminders and auto-clear' }).catch(() => {})
    return next(e)
  })

  // /clear starts a new session without a session.start, so the file moves with it here.
  on('classic.SessionStart', async ($, e, next) => {
    await arm($).catch(() => {})
    // not awaited: the session's start would wait on the command it queues
    if (e.source === 'clear') afterClear($).catch(err => toast($, `Headroom: ${err?.message ?? err}`))
    return next(e)
  })

  // A settings change reloads the mod with no session.start, so each turn arms again.
  // A clear point left from an earlier turn never fires: only this turn's counts.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      // first, before any await: a queued /clear reads it to see that something ran after its safe point
      lastTurn = e.turnId
      await arm($).catch(() => {})
      if (armed) await removeIfThere($, armed).catch(() => {})
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    // read before any await, so a turn starting at idle can't get in between
    const turn = e.turnId
    const typed = turn !== undefined && typedTurn === turn
    if (e.agentId === undefined) lastTurn = turn
    // a reload mid-turn (a setting saved in /headroom) forgets the path; the variable outlives it, so work it out again
    if (!armed && mode !== 'off' && e.agentId === undefined) await arm($).catch(() => {})
    if (armed && e.agentId === undefined) {
      const path = armed
      if (e.reason !== 'answer') {
        // Esc, an error or a refusal: you'll want to see what happened, so the point goes with the turn
        await removeIfThere($, path).catch(() => {})
      } else {
        const point = await readClearPoint($, path).catch(() => undefined)
        // Not awaited: the clear and the next step queue behind this turn.
        if (point) atClearPoint($, point, { turn, typed }).catch(err => toast($, `Headroom: ${err?.message ?? err}`))
      }
    }
    return next(e)
  })

  // Enter on a prompt you typed, mid-turn or not; what the engine slips in for itself (isMeta) isn't you
  on('prompt.submit', ($, e, next) => {
    // your Enter, at the terminal or from the app, typed over a running turn: no origin means it's yours too
    const yours = e.origin === undefined || e.origin.kind === 'composer' || e.origin.kind === 'bridge'
    if (yours && e.turnId !== undefined && !e.command) typedTurn = e.turnId
    return next(e)
    // fails open: a broken check never holds up your prompt
  }).catch(($, e, next) => next(e))

  // Headroom's own queued /clear stands down if a turn ran after the safe point: that turn's work isn't on disk.
  on('command.run', { command: 'clear' }, async ($, e, next) => {
    if (e.origin?.kind !== 'plugin' || e.origin.name !== 'headroom') return next(e)
    const key = await parkKey($)
    const parked = await $.store.get(key)
    if (!parked || parked.turn === lastTurn) return next(e)
    await $.store.delete(key)
    const named = parked.next && typeof parked.next.command === 'string' ? ` Next: ${label(parked.next)}` : ''
    // shown with the plugin's name in front, and kept from the model: it's for you
    return { text: `left the clear out: a turn ran after the safe point, and clearing would lose it.${named}`, isTextDisplayOnly: true }
    // fails open: a broken check never blocks a clear
  }).catch(($, e, next) => next(e))

  on('command.run', { command: PANE }, async ($) => {
    await $.ui.open({ id: PANE, title: 'Headroom', focus: true, closeOnEscape: true })
    return {}
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    return drawPanel($, e)
  })
}
