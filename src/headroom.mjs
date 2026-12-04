// The env var a tool writes its clear point to; unset while auto-clear is off.
export const ENV = 'HEADROOM_CLEAR_POINT'
export const MODES = ['off', 'pause', 'continue']
const PANE = 'headroom'
// how long a step parked for after a clear stays good: the clear lands in well under a second
const PARKED_MS = 60_000

// Only a plugin's or the person's own commands may follow a clear; never a built-in or an MCP prompt.
const RUNNABLE = new Set(['plugin', 'user'])

// Module state: a reload or a settings change starts it over.
let nextPoint
let mode = 'off'
let clearAt = 20
let armed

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
async function arm($) {
  const old = armed
  armed = mode === 'off' ? undefined : clearPointPath((await $.session.info()).transcriptPath)
  if (old && old !== armed) await removeIfThere($, old).catch(() => {})
  // the name stays a literal: validate reads it off the call
  await $.env.set('HEADROOM_CLEAR_POINT', armed)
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

async function runNext($, next) {
  const known = (await $.command.list()).find(c => c.name === next.command)
  if (!known || !RUNNABLE.has(known.source)) {
    $.ui.toast(`Headroom didn't run /${next.command}: only a plugin's or your own command can follow a clear.`)
    return
  }
  await $.command.run(next)
}

async function atClearPoint($, point) {
  const next = parseNext(point.next)
  const { percent } = (await $.session.usage()).context
  const { clear, run } = decide({ mode, clearAt, percent, hasNext: next !== undefined })
  const label = next ? `/${next.command}${next.args ? ' ' + next.args : ''}` : undefined

  if (clear) {
    // the next step waits in the store for the new session's start, so a reload mid-clear can't drop it
    if (run) await $.store.set('next', { ...next, at: await $.clock.now() })
    $.ui.toast(run
      ? `Context was ${percent}% at a safe point: clearing, then running ${label}.`
      : `Context was ${percent}% at a safe point: clearing.${label ? ` Next: ${label}` : ''}`)
    await $.command.run({ command: 'clear' })
  } else if (run) {
    await runNext($, next)
  }
}

// After Headroom's own /clear: run the step it parked, if it's fresh. Anyone else's /clear finds nothing.
async function afterClear($) {
  const parked = await $.store.get('next')
  if (!parked) return
  await $.store.delete('next')
  const fresh = (await $.clock.now()) - (parked.at ?? 0) < PARKED_MS
  if (fresh && typeof parked.command === 'string') await runNext($, { command: parked.command, args: parked.args ?? '' })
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
    $.ui.toast(`${field} takes a whole number from ${min} to ${max}.`)
    return
  }
  const { deny } = await $.config.set({ key: `headroom.${field}`, value: n })
  if (deny) $.ui.toast(`Headroom couldn't save ${field}: ${deny}`)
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
            .then(({ deny }) => { if (deny) $.ui.toast(`Headroom couldn't save autoClear: ${deny}`) }, () => {})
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
  armed = undefined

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
    await arm($).catch(() => {})
    await $.command.register({ name: PANE, description: 'Headroom settings: reminders and auto-clear' }).catch(() => {})
    return next(e)
  })

  // /clear starts a new session without a session.start, so the file moves with it here.
  on('classic.SessionStart', async ($, e, next) => {
    await arm($).catch(() => {})
    // not awaited: the session's start would wait on the command it queues
    if (e.source === 'clear') afterClear($).catch(err => $.ui.toast(`Headroom: ${err?.message ?? err}`))
    return next(e)
  })

  // A settings change reloads the mod with no session.start, so each turn arms again.
  // A clear point left from an earlier turn never fires: only this turn's counts.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await arm($).catch(() => {})
      if (armed) await removeIfThere($, armed).catch(() => {})
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    // a reload mid-turn (a setting saved in /headroom) forgets the path; the variable outlives it, so work it out again
    if (!armed && mode !== 'off' && e.agentId === undefined) await arm($).catch(() => {})
    if (armed && e.agentId === undefined) {
      const path = armed
      if (e.isAborted) {
        // Esc means you're driving; the point goes with the turn.
        await removeIfThere($, path).catch(() => {})
      } else {
        const point = await readClearPoint($, path).catch(() => undefined)
        // Not awaited: the clear and the next step queue behind this turn.
        if (point) atClearPoint($, point).catch(err => $.ui.toast(`Headroom: ${err?.message ?? err}`))
      }
    }
    return next(e)
  })

  on('command.run', { command: PANE }, async ($) => {
    await $.ui.open({ id: PANE, title: 'Headroom', focus: true, closeOnEscape: true })
    return {}
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    return drawPanel($, e)
  })
}
