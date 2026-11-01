# Contributing

```sh
npm install
npm test            # smoke suite + grammar tokenization
npm run smoke       # behavioural checks only
npm run package     # build a .vsix (requires vsce)
```

## The vendored tokenizer

`python/` holds a **real copy** of the Python tokenizer, not a symlink: a
`.vsix` cannot contain a link that escapes the extension root. Its canonical
home is the Sublime plugin in the [`6502-Tools`][tools] repo, where the corpus
gate and the ROM-reference harnesses live.

```sh
npm run sync:check  # report drift against the canonical copy
npm run sync        # copy it in and verify it runs standalone
```

Only the seven files the tokenizer actually imports are vendored; the
development scripts around it stay in `6502-Tools`.

[tools]: https://github.com/thinkyhead/6502-Tools


## The emulator screen (remote-controlled atari800)

`AtariCode800: Show Emulator Screen` and `Run in Emulator Screen` show the Atari inside a VSCode
panel. They need an atari800 build with the remote-control interface (the `-rpc` option); a stock
atari800 will not work. Source and build notes: `~/Projects/Retro/Atari800-RPC` (`tools/rpc/README.md`
documents the wire protocol). Point `ataricode800.rpcEmulatorPath` at the binary, or place one at
`bin/<platform>-<arch>/atari800` inside the extension.

Layers (each testable without VSCode):

- `src/rpc.js` - socket client; replies are `STATUS\nLEN\nBODY`, answered in order.
- `src/emulator.js` - starts the emulator headless (SDL dummy drivers) on a per-workspace socket,
  with a duplicate-launch guard, and wraps the commands. The emulator ignores SIGTERM; `stop()`
  sends `quit` and falls back to SIGKILL.
- `src/keymap.js` - host key -> Atari input; codes are cross-checked against `akey.h` by the tests.
- `src/screen.js` + `media/screen.html` - the panel. The host polls `screen` (a 336x240 frame of
  palette indexes) and the page paints it with a 256-entry palette. HTML is served from the file
  with a nonce CSP; nothing is loaded remotely.

Tests: `node test/emulator.js` (part of `npm test`). The live section drives a real emulator and is
skipped when no RPC build is found; `ATARI800_RPC_BIN` overrides the path.

The panel's Debug column (registers, disassembly at PC, breakpoints, memory page) is fed by
`src/debug.js`, which parses the emulator's `state`, `disasm`, `bp` and `dump` replies. The panel polls
`state` at 4 Hz so Run/Pause follows breakpoints; a counter (`epoch`) discards a poll reply that was in
flight when the user pressed a button. A step finishes asynchronously on the next frame, so read registers
only after `waitPaused()`.

Known limits: stepping can enter the OS interrupt handler while NMI is enabled (as on hardware), and a
headless browser cannot screenshot a `<canvas>` - verify painting by exporting the canvas with
`toDataURL`, not by screenshot. Editing: click a register value, a flag, or a memory byte in the Debug pane (Enter commits, Tab commits and
opens the next byte, Esc cancels). Memory can be poked while the machine runs - a live display can be edited -
but registers and flags only while stopped. A poke goes through the emulator's `MEMORY_PutByte`, so writes to
hardware registers ($D000-$D4FF) take effect and writes to ROM are ignored. Bytes that changed since the last
refresh show in red.

Not done yet: ANTIC/GTIA/POKEY register view, a real debug adapter (DAP) with source-level breakpoints.
