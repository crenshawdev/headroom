![Headroom](https://raw.githubusercontent.com/crenshawdev/foundation/main/assets/headroom/headroom-banner.png)

[![Test](https://github.com/crenshawdev/headroom/actions/workflows/test.yml/badge.svg)](https://github.com/crenshawdev/headroom/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/github/license/crenshawdev/headroom)](LICENSE)

Headroom is a Claude Code mod that reminds you to `/clear` when your session's context fills past a point you choose, and can clear for you at the points a tool like Cadence marks as safe.

A long session fills the context a little at a time, and it's easy to miss the moment a `/clear` would help. Claude Code's own toasts stay up for 4 seconds, which is easy to miss too. Headroom checks the fill after each turn. When it reaches the first reminder point, 33% unless you set another, a toast suggests a `/clear` and stays up for 15 seconds. You get the next reminder only after the fill rises another 10 points.

The toast stays out of the transcript and never reaches the model, so a reminder costs no tokens. Out of the box that's all Headroom does: it never runs `/clear` for you until you turn on auto-clear.

## Install

Headroom is listed in the Foundation marketplace, beside Cadence and burnrate. At the prompt of a Claude Code terminal session:

```text
/plugin marketplace add crenshawdev/foundation
/plugin install headroom@foundation
```

This repository is also its own marketplace, if you'd rather install straight from it:

```text
/plugin marketplace add crenshawdev/headroom
/plugin install headroom@headroom
```

Install it from one of the two, not both. Pick a scope when the install asks. Headroom runs in that session right away, and at the user scope it loads in every session you start after. The install also shows a screen where you can set the options below.

In the desktop app, click + next to the prompt box, then Plugins, add the marketplace `crenshawdev/foundation`, then add the plugin.

## Usage

There's nothing to run. Once it's installed, Headroom checks the context fill after each turn and shows a toast when it reaches the first reminder point. The points and the toast time are under [Settings](#settings).

## How the reminders work

- The first toast shows when a reading reaches the first point: "Context is 33% full. Consider /clear to start fresh."
- The next point is the fill at that reminder plus the step. A jump from 33% to 60% gives one toast at 60%, and the next comes at 70%.
- A reading below the first point, as after a `/clear`, starts the reminders over.
- A turn with no context reading shows nothing and moves nothing.

## Auto-clear

A `/clear` is only safe when nothing the session still needs lives in the conversation alone. Headroom can't tell when that is, so it leaves the call to the tool doing the work. [Cadence](https://github.com/crenshawdev/cadence) marks a safe point at the end of each command, once its work is on disk, along with the command that picks up from there. At a safe point, Headroom checks the fill and does what the `autoClear` setting says:

| `autoClear` | Fill at or above the clear point | Fill below it |
|---|---|---|
| `off` (the default) | Nothing; the reminders still show | Nothing |
| `pause` | Clears, then waits for you, with a toast naming the next command | Nothing |
| `continue` | Clears, then runs the next command | Runs the next command without a clear |

The clear point is `clearAt`, 20% unless you set another. It's separate from the reminder points, so you can have reminders at 33% and clears at 20%, or the other way round.

If you type something while a step is finishing, Headroom leaves the clear for you, since that exchange isn't on disk. With `continue`, a run goes from step to step on its own until a step asks you something. Press Esc to stop it: after an interrupt, Headroom drops that turn's safe point and Claude Code holds back every mod's calls until you type again.

After a safe point Headroom runs only Cadence's commands, never your own, another plugin's, a built-in or an MCP prompt. A safe point can be planted by anything that can write a file in your session, a prompt-injected instruction included, so the command it names is held to the one tool Headroom was built with.

### Marking a safe point from your own tool

While auto-clear is on, Headroom sets `HEADROOM_CLEAR_POINT` in the session's environment to a file beside the session's transcript. To mark a safe point, write JSON there before the turn ends:

```json
{ "next": "/cadence:cad-agile" }
```

`next` is optional. Headroom reads the file once the turn ends and deletes it, and it ignores a file left from an earlier turn. Any tool's safe point gets the clear, but `continue` runs `next` only when it's one of Cadence's commands; for anything else Headroom names it in a toast and waits. With auto-clear off the variable is unset, so a tool that checks it first writes nothing.

## Settings

Change these in `/config`, or run `/headroom` for a panel with all of them and the current fill.

| Setting | Key | Default | Range |
|---|---|---|---|
| First reminder point, in percent | `firstPoint` | 33 | 1 to 100 |
| Step between reminders, in points | `step` | 10 | 1 to 100 |
| How long a toast stays up, in seconds | `toastSeconds` | 15 | 1 to 300 |
| What to do at a safe point | `autoClear` | `off` | `off`, `pause`, `continue` |
| Clear point, in percent | `clearAt` | 20 | 1 to 100 |

## Limits

- Reminders come only after a turn. Claude Code reports the fill after each turn and reports nothing at the moment of a `/clear`, so the reminders start over on the reading after your next turn.
- The next reminder point lives in memory. Nothing is saved between sessions, and a settings change reloads the mod and starts again from the first point.
- If you set the first point below the fill a fresh context already starts at, a `/clear` never drops the reading below it, so the reminders don't start over.
- The fill is the share of the model's whole context window, as Claude Code reports it to mods. Some status lines measure against the auto-compact window instead, so their number can read higher than Headroom's.
- Auto-clear acts only at a safe point a tool marks. Without one it never clears, however full the context gets.
- A fresh Cadence session starts close to 10% full once its command has loaded, so a clear point under about 15% clears at nearly every safe point.
- The settings panel draws in the terminal and in the desktop app's Code tab. Everywhere else, use `/config`.

## Development

Headroom is built and tested against Claude Code 2.1.330. The coverage gate needs Node 26.7 or later, and CI runs 26.13.1.

To run it from a clone for one session:

```text
claude --plugin-dir /path/to/headroom
```

To run the tests:

```text
node --test
claude plugin test
```

`node --test` runs the unit suite, and the `test` job in CI runs it with an 85% line and branch coverage gate on `src/`. `claude plugin test` drives the mod through Claude Code's own test kit and runs locally only.

## License

Headroom is maintained by John Crenshaw and distributed under the [MIT License](LICENSE).
