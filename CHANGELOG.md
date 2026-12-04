# Changelog

All notable changes to Headroom are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.2.0] - 2026-12-04

### Added

- Auto-clear, off by default. At a safe point a tool marks, `pause` clears once the fill reaches `clearAt` and waits for you, and `continue` clears at that point and runs the next command either way. Cadence marks a safe point at the end of each command, and only Cadence's commands run unattended. If you type while a step is finishing, or a turn runs between the safe point and the clear, Headroom leaves the clear to you.
- `clearAt`, the fill at which auto-clear clears, 20% by default and separate from the reminder points.
- `HEADROOM_CLEAR_POINT`, the file a tool writes a safe point to while auto-clear is on.
- `/headroom`, a panel with every setting and the current fill.

## [0.1.0] - 2026-11-22

The first version. Headroom is a Claude Code mod that shows a toast suggesting
`/clear` when the context fill reaches a point you choose, 33% by default. The
toast stays up for 15 seconds, the next one comes after the fill rises another
10 points, and a reading below the first point, as after a `/clear`, starts the
reminders over. All three numbers are settings in `/config`: `firstPoint`,
`step` and `toastSeconds`. The toast never reaches the transcript or the
model, so a reminder costs no tokens.

[0.2.0]: https://github.com/crenshawdev/headroom/releases/tag/v0.2.0
[0.1.0]: https://github.com/crenshawdev/headroom/releases/tag/v0.1.0
