import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { clearPointPath, decide, parseNext, register } from '../src/headroom.mjs'

const manifest = JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'))
const defaults = Object.fromEntries(Object.entries(manifest.userConfig).map(([key, field]) => [key, field.default]))

const TRANSCRIPT = '/home/me/.claude/projects/p/abc.jsonl'
const POINT = '/home/me/.claude/projects/p/abc.clear-point.json'

// the queued clear and next step run off the hook's back; let them land
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0)) }

// A stand-in engine: files, settings rows, commands, and a record of every call that matters.
function fakeEngine({ percent = 10, commands = [], rows = [], denySet, store: sharedStore, process = 'p1' } = {}) {
  const files = new Map()
  const envVars = new Map([['HEADROOM_PROCESS', process]])
  const calls = { env: [], run: [], toasts: [], opened: [], sets: [], registered: [] }
  const el = type => props => ({ type, props })
  const store = sharedStore ?? new Map()
  const $ = {
    envVars,
    files,
    calls,
    percent,
    now: 1000,
    store: {
      map: store,
      get: async k => store.get(k),
      set: async (k, v) => { store.set(k, v) },
      delete: async k => { store.delete(k) },
    },
    clock: { now: async () => $.now },
    env: {
      get: async name => envVars.get(name),
      set: async (name, value) => {
        if (name !== 'HEADROOM_PROCESS') calls.env.push([name, value])
        envVars.set(name, value)
        return {}
      },
    },
    session: {
      info: async () => ({ transcriptPath: TRANSCRIPT }),
      usage: async () => ({ context: { window: 200000, percent: $.percent }, rateLimits: [], startedAt: 0 }),
    },
    fs: {
      stat: async () => ({ kind: 'file', size: 1, mtimeMs: $.now, isLink: false }),
      exists: async p => files.has(p),
      read: async p => files.get(p),
      remove: async p => { files.delete(p) },
    },
    command: {
      list: async () => commands,
      run: async c => { calls.run.push(c); return { text: '' } },
      register: async c => { calls.registered.push(c.name); return { command: c.name } },
    },
    config: {
      list: async () => rows,
      set: async a => { calls.sets.push(a); return denySet ? { deny: denySet } : { value: a.value } },
    },
    ui: {
      toast: (text, opts) => calls.toasts.push({ text, timeoutMs: opts?.timeoutMs }),
      open: async o => { calls.opened.push(o.id) },
      resolve: () => ({ Box: el('Box'), Text: el('Text'), Select: el('Select'), Input: el('Input') }),
    },
  }
  return $
}

// Registers the mod and hands back each hook by its event, and a command.run hook by its command.
function load(options = defaults) {
  const hooks = {}
  const catches = {}
  register((event, ...rest) => {
    const key = rest.length > 1 && rest[0].command ? `${event}:${rest[0].command}` : event
    hooks[key] = rest.at(-1)
    return { catch: handler => { catches[key] = handler } }
  }, options)
  const pass = async e => ({ passed: e })
  const fire = (event, $, e = {}) => hooks[event]($, e, pass)
  return { hooks, catches, fire }
}

// The key this process parks under: session.start mints a fresh token, so read it off the fake's env.
const parkedKey = $ => `clear:${$.envVars.get('HEADROOM_PROCESS')}`

// Feeds each reading through session.measure and returns the readings that toasted.
async function toastedAt(options, readings) {
  const mod = load(options)
  const $ = fakeEngine()
  const hits = []
  for (const percent of readings) {
    const before = $.calls.toasts.length
    const context = percent === undefined ? { window: 200000 } : { window: 200000, percent }
    await mod.fire('session.measure', $, { context })
    assert.ok($.calls.toasts.length - before <= 1)
    if ($.calls.toasts.length > before) hits.push(percent)
  }
  return { hits, toasts: $.calls.toasts }
}

// An auto-clear session armed and sitting at a clear point.
async function atPoint(options, point, engine) {
  const mod = load({ ...defaults, ...options })
  const $ = fakeEngine(engine)
  await mod.fire('session.start', $)
  if (point !== undefined) $.files.set(POINT, typeof point === 'string' ? point : JSON.stringify(point))
  await mod.fire('turn.complete', $, { isAborted: false, reason: 'answer', turnId: 'tp' })
  await settle()
  return $
}

const cadence = [{ name: 'cadence:cad-agile', description: '', source: 'plugin', plugin: 'cadence' }]
const cadenceUnnamed = [{ name: 'cadence:cad-agile', description: '', source: 'plugin' }]

test('passes each measure event on untouched', async () => {
  const mod = load()
  const result = await mod.fire('session.measure', fakeEngine(), { context: { window: 200000, percent: 10 } })
  assert.equal(result.passed.context.percent, 10)
})

test('default settings: toasts at 33 and then 10 points later, 15 s, naming /clear', async () => {
  const { hits, toasts } = await toastedAt(defaults, [32, 33, 40, 42, 43])
  assert.deepEqual(hits, [33, 43])
  for (const toast of toasts) {
    assert.match(toast.text, /\/clear/)
    assert.equal(toast.timeoutMs, 15000)
  }
})

test('a jump gives one toast and the next comes a step above the jump', async () => {
  assert.deepEqual((await toastedAt(defaults, [20, 60, 61, 65, 69, 70])).hits, [60, 70])
})

test('first point, step and toast seconds come from the options', async () => {
  const { hits, toasts } = await toastedAt({ ...defaults, firstPoint: 20, step: 5, toastSeconds: 30 }, [19, 20, 21, 24, 25])
  assert.deepEqual(hits, [20, 25])
  assert.equal(toasts[0].timeoutMs, 30000)
})

test('a missing reading shows nothing and moves nothing', async () => {
  assert.deepEqual((await toastedAt(defaults, [33, undefined, 40, 43])).hits, [33, 43])
})

test('a reading below the first point starts the reminders over', async () => {
  assert.deepEqual((await toastedAt(defaults, [33, 43, 10, undefined, 33])).hits, [33, 43, 33])
})

test('the manifest ships auto-clear off with the clear point at 20', () => {
  assert.equal(defaults.autoClear, 'off')
  assert.deepEqual(manifest.userConfig.autoClear.options, ['off', 'pause', 'continue'])
  assert.equal(defaults.clearAt, 20)
})

test('the clear-point file sits beside the transcript', () => {
  assert.equal(clearPointPath(TRANSCRIPT), POINT)
  assert.equal(clearPointPath(''), undefined)
  assert.equal(clearPointPath(undefined), undefined)
})

test('parseNext takes one slash command and its arguments, and nothing else', () => {
  assert.deepEqual(parseNext('/cadence:cad-agile'), { command: 'cadence:cad-agile', args: '' })
  assert.deepEqual(parseNext(' /cad-execute 3 '), { command: 'cad-execute', args: '3' })
  assert.equal(parseNext('cad-execute 3'), undefined)
  assert.equal(parseNext('/a:b:c'), undefined)
  assert.equal(parseNext('/x\nrm -rf'), undefined)
  const started = performance.now()
  assert.deepEqual(parseNext('/x' + ' '.repeat(50000) + '!'), { command: 'x', args: '!' })
  assert.equal(parseNext('/x' + ':a'.repeat(25000)), undefined)
  assert.ok(performance.now() - started < 50, 'long inputs parse in linear time')
  assert.deepEqual(parseNext('/x\targ  two'), { command: 'x', args: 'arg  two' })
  assert.equal(parseNext(42), undefined)
})

test('decide: off never acts, pause only clears, continue clears and runs', () => {
  const at = (mode, percent, hasNext = true) => decide({ mode, clearAt: 20, percent, hasNext })
  assert.deepEqual(at('off', 90), { clear: false, run: false })
  assert.deepEqual(at('bogus', 90), { clear: false, run: false })
  assert.deepEqual(at('pause', 20), { clear: true, run: false })
  assert.deepEqual(at('pause', 19), { clear: false, run: false })
  assert.deepEqual(at('continue', 20), { clear: true, run: true })
  assert.deepEqual(at('continue', 19), { clear: false, run: true })
  assert.deepEqual(at('continue', 19, false), { clear: false, run: false })
  assert.deepEqual(at('continue', undefined), { clear: false, run: true })
})

test('off leaves the env var unset and registers /headroom', async () => {
  const mod = load()
  const $ = fakeEngine()
  await mod.fire('session.start', $)
  assert.deepEqual($.calls.env, [['HEADROOM_CLEAR_POINT', undefined]])
  assert.deepEqual($.calls.registered, ['headroom'])
})

test('auto-clear points the env var at this session\'s file', async () => {
  const mod = load({ ...defaults, autoClear: 'pause' })
  const $ = fakeEngine()
  await mod.fire('session.start', $)
  assert.deepEqual($.calls.env, [['HEADROOM_CLEAR_POINT', POINT]])
})

test('a /clear moves the env var to the new session and drops the old file', async () => {
  const mod = load({ ...defaults, autoClear: 'pause' })
  const $ = fakeEngine()
  await mod.fire('session.start', $)
  $.files.set(POINT, '{}')
  $.session.info = async () => ({ transcriptPath: '/home/me/.claude/projects/p/def.jsonl' })
  await mod.fire('classic.SessionStart', $, { source: 'clear' })
  assert.deepEqual($.calls.env.at(-1), ['HEADROOM_CLEAR_POINT', '/home/me/.claude/projects/p/def.clear-point.json'])
  assert.equal($.files.has(POINT), false)
})

// What the engine does after Headroom's /clear: a new session starts with source clear.
async function newSessionAfterClear($, options = { autoClear: 'continue' }) {
  const mod = load({ ...defaults, ...options })
  await mod.fire('classic.SessionStart', $, { source: 'clear' })
  await settle()
}

test('pause past the clear point clears, then names the next step in the new session and waits', async () => {
  const $ = await atPoint({ autoClear: 'pause' }, { next: '/cadence:cad-agile' }, { percent: 24, commands: cadence })
  assert.deepEqual($.calls.run, [{ command: 'clear' }])
  assert.equal($.files.has(POINT), false)
  await newSessionAfterClear($, { autoClear: 'pause' })
  assert.deepEqual($.calls.run, [{ command: 'clear' }], 'pause runs nothing after the clear')
  assert.deepEqual($.calls.toasts.at(-1), { text: 'Cleared at 24%. Next: /cadence:cad-agile', timeoutMs: 15000 })
  assert.equal($.store.map.has(parkedKey($)), false)
})

test('pause below the clear point does nothing', async () => {
  const $ = await atPoint({ autoClear: 'pause' }, { next: '/cadence:cad-agile' }, { percent: 10, commands: cadence })
  assert.deepEqual($.calls.run, [])
  assert.deepEqual($.calls.toasts, [])
})

test('pause with no next step clears with a plain toast', async () => {
  const $ = await atPoint({ autoClear: 'pause' }, {}, { percent: 30 })
  assert.deepEqual($.calls.run, [{ command: 'clear' }])
  await newSessionAfterClear($, { autoClear: 'pause' })
  assert.equal($.calls.toasts.at(-1).text, 'Cleared at 30%.')
})

test('continue past the clear point clears, then the new session runs the next step', async () => {
  const $ = await atPoint({ autoClear: 'continue' }, { next: '/cadence:cad-agile' }, { percent: 24, commands: cadence })
  assert.deepEqual($.calls.run, [{ command: 'clear' }])
  await newSessionAfterClear($)
  assert.deepEqual($.calls.run, [{ command: 'clear' }, { command: 'cadence:cad-agile', args: '' }])
  assert.equal($.calls.toasts.at(-1).text, 'Cleared at 24%: running /cadence:cad-agile.')
  assert.equal($.store.map.has(parkedKey($)), false, 'the parked step runs once')
})

test('a reload between the clear and the new session still runs the next step', async () => {
  // and a Cadence command the engine can't name a plugin for still counts by its namespace
  const $ = await atPoint({ autoClear: 'continue' }, { next: '/cadence:cad-agile' }, { percent: 24, commands: cadenceUnnamed })
  // newSessionAfterClear loads a fresh module, as a reload would
  await newSessionAfterClear($)
  assert.deepEqual($.calls.run.at(-1), { command: 'cadence:cad-agile', args: '' })
})

test('a parked step older than a minute is dropped, not run', async () => {
  const $ = await atPoint({ autoClear: 'continue' }, { next: '/cadence:cad-agile' }, { percent: 24, commands: cadence })
  $.now += 61_000
  await newSessionAfterClear($)
  assert.deepEqual($.calls.run, [{ command: 'clear' }])
  assert.equal($.store.map.has(parkedKey($)), false)
  assert.match($.calls.toasts.at(-1).text, /ran late, so it started nothing\. Next: \/cadence:cad-agile/)
})

test('another session\'s /clear never runs this one\'s parked step', async () => {
  const shared = new Map()
  const $ = await atPoint({ autoClear: 'continue' }, { next: '/cadence:cad-agile' }, { percent: 24, commands: cadence, store: shared })
  const elsewhere = fakeEngine({ commands: cadence, store: shared, process: 'p2' })
  await newSessionAfterClear(elsewhere)
  assert.deepEqual(elsewhere.calls.run, [])
  assert.equal(shared.has(parkedKey($)), true, 'still there for its own session')
  await newSessionAfterClear($)
  assert.deepEqual($.calls.run.at(-1), { command: 'cadence:cad-agile', args: '' })
})

test('a process without a token makes one, once', async () => {
  const $ = fakeEngine({ process: undefined })
  $.store.map.set('clear:x', {})
  await newSessionAfterClear($)
  assert.deepEqual($.calls.run, [])
})

// One step's turn, tp: what was typed during it, then its safe point, then its end.
async function stepWith(submits, { mode = 'continue', percent = 50 } = {}) {
  const mod = load({ ...defaults, autoClear: mode })
  const $ = fakeEngine({ percent, commands: cadence })
  await mod.fire('session.start', $)
  await mod.fire('turn.start', $, { text: '/cadence:cad-agile', turnId: 'tp' })
  for (const s of submits) await mod.fire('prompt.submit', $, { text: 'x', ...s })
  $.files.set(POINT, JSON.stringify({ next: '/cadence:cad-agile' }))
  await mod.fire('turn.complete', $, { isAborted: false, reason: 'answer', turnId: 'tp' })
  await settle()
  return $
}

test('anything you typed during the step leaves the clear and the next step to you', async () => {
  for (const origin of [undefined, { kind: 'composer' }, { kind: 'bridge' }]) {
    const $ = await stepWith([{ turnId: 'tp', ...(origin ? { origin } : {}) }])
    assert.deepEqual($.calls.run, [], JSON.stringify(origin))
    assert.equal($.calls.toasts.at(-1).text, 'You wrote during this step, so Headroom left it to you. Next: /cadence:cad-agile')
  }
})

test('typing over an earlier turn, a slash command, or a notification is not you writing during this step', async () => {
  const $ = await stepWith([
    { turnId: 't0', origin: { kind: 'composer' } },
    { turnId: 'tp', command: { name: 'cadence:cad-progress' }, origin: { kind: 'composer' } },
    { turnId: 'tp', origin: { kind: 'task-notification' } },
    { origin: { kind: 'composer' } },
  ])
  assert.deepEqual($.calls.run, [{ command: 'clear' }])
})

test('below the clear point in pause, your typing changes nothing and says nothing', async () => {
  const $ = await stepWith([{ turnId: 'tp' }], { mode: 'pause', percent: 5 })
  assert.deepEqual($.calls.run, [])
  assert.deepEqual($.calls.toasts, [])
})

test('the prompt.submit hook passes every prompt on, and fails open', async () => {
  const mod = load()
  const $ = fakeEngine()
  assert.equal((await mod.fire('prompt.submit', $, { text: 'x' })).passed.text, 'x')
  assert.equal((await mod.catches['prompt.submit']($, { text: 'y' }, async e => ({ passed: e }))).passed.text, 'y')
})

test('pause names a non-Cadence next step after the clear without refusing it first', async () => {
  const $ = await atPoint({ autoClear: 'pause' }, { next: '/deploy prod' }, { percent: 24 })
  assert.deepEqual($.calls.run, [{ command: 'clear' }])
  assert.deepEqual($.calls.toasts, [], 'nothing to refuse: pause runs nothing')
  await newSessionAfterClear($, { autoClear: 'pause' })
  assert.equal($.calls.toasts.at(-1).text, 'Cleared at 24%. Next: /deploy prod')
})

test('a Cadence command the engine names with its marketplace still runs', async () => {
  const cmds = [{ name: 'cadence:cad-agile', description: '', source: 'plugin', plugin: 'cadence@foundation' }]
  const $ = await atPoint({ autoClear: 'continue' }, { next: '/cadence:cad-agile' }, { percent: 5, commands: cmds })
  assert.deepEqual($.calls.run, [{ command: 'cadence:cad-agile', args: '' }])
})

test('session.start mints a fresh token, so a claude this one starts parks apart from it', async () => {
  const mod = load()
  const $ = fakeEngine({ process: 'inherited' })
  await mod.fire('session.start', $)
  assert.notEqual($.envVars.get('HEADROOM_PROCESS'), 'inherited')
})

test('a turn that runs between the safe point and the clear stops the clear, and names the next step', async () => {
  const mod = load({ ...defaults, autoClear: 'pause' })
  const $ = fakeEngine({ percent: 24, commands: cadence })
  await mod.fire('session.start', $)
  $.files.set(POINT, JSON.stringify({ next: '/cadence:cad-agile' }))
  await mod.fire('turn.complete', $, { isAborted: false, reason: 'answer', turnId: 'tp' })
  // a slash command queued for idle starts its turn before the parked entry exists
  await mod.fire('turn.start', $, { text: '/cadence:cad-progress', turnId: 't9' })
  await settle()
  const origin = { kind: 'plugin', name: 'headroom' }
  const r = await mod.fire('command.run:clear', $, { command: 'clear', args: '', origin })
  assert.deepEqual(r, { text: 'left the clear out: a turn ran after the safe point, and clearing would lose it. Next: /cadence:cad-agile', isTextDisplayOnly: true })
  assert.equal($.store.map.has(parkedKey($)), false)
})

test('Headroom\'s clear goes ahead when nothing ran in between, and anyone else\'s clear always does', async () => {
  const mod = load({ ...defaults, autoClear: 'pause' })
  const $ = fakeEngine({ percent: 24 })
  await mod.fire('session.start', $)
  $.files.set(POINT, '{}')
  await mod.fire('turn.complete', $, { isAborted: false, reason: 'answer', turnId: 'tp' })
  await settle()
  const mine = await mod.fire('command.run:clear', $, { command: 'clear', args: '', origin: { kind: 'plugin', name: 'headroom' } })
  assert.equal(mine.passed.command, 'clear')
  await mod.fire('turn.start', $, { text: 'x', turnId: 't' })
  const typed = await mod.fire('command.run:clear', $, { command: 'clear', args: '', origin: { kind: 'composer' } })
  assert.equal(typed.passed.command, 'clear')
  assert.equal((await mod.catches['command.run:clear']($, {}, async e => ({ passed: e }))).passed !== undefined, true)
})

test('your own /clear runs nothing', async () => {
  const $ = fakeEngine({ commands: cadence })
  await newSessionAfterClear($)
  const other = load({ ...defaults, autoClear: 'continue' })
  await other.fire('classic.SessionStart', $, { source: 'startup' })
  await settle()
  assert.deepEqual($.calls.run, [])
})

test('a parked step that went bad is not run', async () => {
  const $ = fakeEngine({ commands: cadence })
  $.store.map.set(parkedKey($), { run: true, next: { args: '' }, percent: 30, at: 1000 })
  await newSessionAfterClear($)
  assert.deepEqual($.calls.run, [])
})

test('a failed parked step shows a toast', async () => {
  const $ = fakeEngine({ commands: cadence })
  $.store.map.set(parkedKey($), { run: true, next: { command: 'cadence:cad-agile', args: '' }, percent: 30, at: 1000 })
  $.command.run = async () => { throw new Error('refused') }
  await newSessionAfterClear($)
  assert.match($.calls.toasts.at(-1).text, /Headroom: refused/)
})

test('continue below the clear point runs the next step without a clear', async () => {
  const cmds = [{ name: 'cadence:cad-execute', description: '', source: 'plugin' }]
  const $ = await atPoint({ autoClear: 'continue' }, { next: '/cadence:cad-execute 3' }, { percent: 5, commands: cmds })
  assert.deepEqual($.calls.run, [{ command: 'cadence:cad-execute', args: '3' }])
})

test('only Cadence\'s commands run: not your own, not another plugin\'s, not one posing as Cadence', async () => {
  const cmds = [
    { name: 'deploy', description: '', source: 'user' },
    { name: 'other:go', description: '', source: 'plugin', plugin: 'other' },
    { name: 'cadence:fake', description: '', source: 'plugin', plugin: 'other' },
    { name: 'cadence:cad-agile', description: '', source: 'user' },
  ]
  for (const next of ['/deploy prod', '/other:go', '/cadence:fake', '/cadence:cad-agile']) {
    const $ = await atPoint({ autoClear: 'continue' }, { next }, { percent: 5, commands: cmds })
    assert.deepEqual($.calls.run, [], next)
    assert.match($.calls.toasts[0].text, /only Cadence's commands run/, next)
  }
})

test('continue refuses a built-in or unknown next step', async () => {
  const builtin = [{ name: 'logout', description: '', source: 'builtin' }]
  let $ = await atPoint({ autoClear: 'continue' }, { next: '/logout' }, { percent: 5, commands: builtin })
  assert.deepEqual($.calls.run, [])
  assert.match($.calls.toasts[0].text, /won't run \/logout for you/)
  $ = await atPoint({ autoClear: 'continue' }, { next: '/nope' }, { percent: 5 })
  assert.deepEqual($.calls.run, [])
})

test('a clear point that is not JSON still clears, with no next step', async () => {
  const $ = await atPoint({ autoClear: 'continue' }, 'not json', { percent: 50 })
  assert.deepEqual($.calls.run, [{ command: 'clear' }])
  const nul = await atPoint({ autoClear: 'continue' }, 'null', { percent: 50 })
  assert.deepEqual(nul.calls.run, [{ command: 'clear' }])
})

test('a turn with no clear point does nothing', async () => {
  const $ = await atPoint({ autoClear: 'continue' }, undefined, { percent: 90 })
  assert.deepEqual($.calls.run, [])
})

test('a clear that fails shows a toast and parks nothing', async () => {
  const mod = load({ ...defaults, autoClear: 'pause' })
  const $ = fakeEngine({ percent: 50 })
  $.command.run = async () => { throw new Error('refused') }
  await mod.fire('session.start', $)
  $.files.set(POINT, '{}')
  await mod.fire('turn.complete', $, { isAborted: false, reason: 'answer' })
  await settle()
  assert.match($.calls.toasts.at(-1).text, /Headroom: refused/)
  assert.equal($.store.map.has(parkedKey($)), false)
})

test('a settings change mid-session arms at the next turn, with no session.start', async () => {
  const mod = load({ ...defaults, autoClear: 'continue' })
  const $ = fakeEngine()
  await mod.fire('turn.start', $, { text: 'hi', turnId: 't' })
  assert.deepEqual($.calls.env, [['HEADROOM_CLEAR_POINT', POINT]])
  const off = load()
  await off.fire('turn.start', $, { text: 'hi', turnId: 't2' })
  assert.deepEqual($.calls.env.at(-1), ['HEADROOM_CLEAR_POINT', undefined])
})

test('a reload mid-turn still reads that turn\'s point at the end of it', async () => {
  const mod = load({ ...defaults, autoClear: 'continue' })
  const $ = fakeEngine({ percent: 50 })
  // no session.start or turn.start since the reload: the module never armed
  $.files.set(POINT, JSON.stringify({ next: '/cadence:cad-agile' }))
  await mod.fire('turn.complete', $, { isAborted: false, reason: 'answer' })
  await settle()
  assert.deepEqual($.calls.run, [{ command: 'clear' }])
})

test('a point left from an earlier turn is dropped when the next turn starts', async () => {
  const mod = load({ ...defaults, autoClear: 'continue' })
  const $ = fakeEngine({ percent: 90 })
  await mod.fire('session.start', $)
  $.files.set(POINT, '{}')
  await mod.fire('turn.start', $, { text: 'hi', turnId: 't' })
  assert.equal($.files.has(POINT), false)
})

test('an interrupted, failed or refused turn drops its point and does nothing', async () => {
  for (const reason of ['aborted', 'error', 'refusal']) {
    const mod = load({ ...defaults, autoClear: 'continue' })
    const $ = fakeEngine({ percent: 90 })
    await mod.fire('session.start', $)
    $.files.set(POINT, '{}')
    await mod.fire('turn.complete', $, { isAborted: reason === 'aborted', reason })
    await settle()
    assert.equal($.files.has(POINT), false, reason)
    assert.deepEqual($.calls.run, [], reason)
  }
})

test('turning auto-clear off sweeps a point already written', async () => {
  const mod = load()
  const $ = fakeEngine()
  $.files.set(POINT, '{}')
  await mod.fire('turn.start', $, { text: 'hi', turnId: 't' })
  assert.equal($.files.has(POINT), false)
})

test('a subagent\'s turn never reads the point', async () => {
  const mod = load({ ...defaults, autoClear: 'continue' })
  const $ = fakeEngine({ percent: 90 })
  await mod.fire('session.start', $)
  $.files.set(POINT, '{}')
  await mod.fire('turn.start', $, { agentId: 'a1' })
  await mod.fire('turn.complete', $, { isAborted: false, reason: 'answer', agentId: 'a1' })
  await settle()
  assert.equal($.files.has(POINT), true)
  assert.deepEqual($.calls.run, [])
})

test('off ignores a point on disk', async () => {
  const mod = load()
  const $ = fakeEngine({ percent: 90 })
  await mod.fire('session.start', $)
  $.files.set(POINT, '{}')
  await mod.fire('turn.complete', $, { isAborted: false, reason: 'answer' })
  await settle()
  assert.deepEqual($.calls.run, [])
})

test('/headroom opens the settings panel and prints nothing', async () => {
  const mod = load()
  const $ = fakeEngine()
  assert.deepEqual(await mod.fire('command.run:headroom', $, { command: 'headroom' }), {})
  assert.deepEqual($.calls.opened, ['headroom'])
})

test('the panel leaves other panes alone', async () => {
  const mod = load()
  const result = await mod.fire('ui.render', fakeEngine(), { component: 'Pane', requestId: 'other' })
  assert.equal(result.passed.requestId, 'other')
})

// Every element in a drawn tree, flattened.
const flat = node => [node, ...(node.props.children ?? []).filter(c => c && typeof c === 'object').flatMap(flat)]

async function drawn(engine) {
  const mod = load()
  const $ = fakeEngine(engine)
  const tree = await mod.fire('ui.render', $, { component: 'Pane', requestId: 'headroom' })
  const byKey = Object.fromEntries(flat(tree).filter(n => n.props.key).map(n => [n.props.key, n]))
  return { $, tree, byKey }
}

const rows = [
  { key: 'headroom.autoClear', value: 'continue' },
  { key: 'headroom.clearAt', value: 20 },
  { key: 'headroom.firstPoint', value: 33 },
  { key: 'theme', value: 'dark' },
]

test('the panel shows the fill and every setting as it stands', async () => {
  const { tree, byKey } = await drawn({ percent: 12, rows })
  assert.equal(tree.props.children[0].props.children[0], 'Context now: 12%')
  assert.equal(byKey.autoClear.props.value, 'continue')
  assert.equal(byKey.clearAt.props.placeholder, 'now 20 · 1 to 100')
  assert.equal(byKey.firstPoint.props.placeholder, 'now 33 · 1 to 100')
  assert.equal(byKey.step.props.placeholder, 'now unset · 1 to 100')
  assert.equal(byKey.clearAt.props.value, undefined, 'a drawn value would wipe what you type')
  assert.deepEqual(Object.keys(byKey).sort(), ['autoClear', 'clearAt', 'firstPoint', 'step', 'toastSeconds'])
})

test('the panel says when there is no reading and shows off for an unknown mode', async () => {
  const { tree, byKey } = await drawn({ percent: null, rows: [{ key: 'headroom.autoClear', value: 'weird' }] })
  assert.equal(tree.props.children[0].props.children[0], 'Context now: no reading yet')
  assert.equal(byKey.autoClear.props.value, 'off')
})

test('picking a mode saves it through /config', async () => {
  const { $, byKey } = await drawn({ rows })
  byKey.autoClear.props.onSelect('pause')
  await settle()
  assert.deepEqual($.calls.sets, [{ key: 'headroom.autoClear', value: 'pause' }])
})

test('a refused save says so', async () => {
  const { $, byKey } = await drawn({ rows, denySet: 'locked by policy' })
  byKey.autoClear.props.onSelect('pause')
  byKey.clearAt.props.onSubmit('30')
  await settle()
  assert.equal($.calls.toasts.length, 2)
  assert.match($.calls.toasts[0].text, /locked by policy/)
})

test('a number saves only when it is whole and in range', async () => {
  const { $, byKey } = await drawn({ rows })
  byKey.clearAt.props.onSubmit(' 25 ')
  byKey.clearAt.props.onSubmit('0')
  byKey.toastSeconds.props.onSubmit('301')
  byKey.step.props.onSubmit('2.5')
  await settle()
  assert.deepEqual($.calls.sets, [{ key: 'headroom.clearAt', value: 25 }])
  assert.equal($.calls.toasts.length, 3)
  assert.match($.calls.toasts[0].text, /clearAt takes a whole number from 1 to 100/)
})
