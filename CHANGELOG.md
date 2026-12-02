# Changelog

All notable changes to Headroom are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.1.0] - 2026-11-22

The first version. Headroom is a Claude Code mod that shows a toast suggesting
`/clear` when the context fill reaches a point you choose, 33% by default. The
toast stays up for 15 seconds, the next one comes after the fill rises another
10 points, and a reading below the first point, as after a `/clear`, starts the
reminders over. All three numbers are settings in `/config`: `firstPoint`,
`step` and `toastSeconds`. The toast never reaches the transcript or the
model, so a reminder costs no tokens.

[0.1.0]: https://github.com/crenshawdev/headroom/releases/tag/v0.1.0
