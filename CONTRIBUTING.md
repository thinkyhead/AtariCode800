# Contributing

```sh
npm install
npm test            # smoke suite + grammar tokenization
npm run smoke       # behavioural checks only
npm run package     # build a .vsix (requires vsce)
```

## The vendored tokenizer

`python/` holds a **real copy** of the Python tokenizer, not a symlink: a
`.vsix` cannot contain a link that escapes the extension root. Its home is the
Sublime plugin in the [`6502-Tools`][tools] repo, where the corpus gate and the
ROM-reference harnesses live.

The copy is **pinned**, not synced to whatever is checked out locally:
`python/UPSTREAM.json` records the 6502-Tools tag (or commit) it came from and a
SHA-256 for each file. `npm test` verifies the files against that pin, offline,
so a clean clone and CI behave like your machine. The extension itself only ever
runs the bundled copy (or the `basicToolPath` setting); it never looks for a
6502-Tools checkout.

```sh
npm run sync:check          # verify python/ against its pin (what npm test does)
npm run sync -- v1.2.0      # re-pin to a 6502-Tools tag (or commit) and verify it runs standalone
tools/sync_tokenizer.sh --diff [REF]   # compare python/ with a ref (default: the pin)
```

To change the tokenizer: fix it in 6502-Tools, commit, **tag a release there**,
then `npm run sync -- <tag>` here and commit `python/` with `UPSTREAM.json`. Never
edit `python/` by hand. (`--from` records only the commit if the ref is not a tag,
and warns.) Set `TOOLS_REPO` if 6502-Tools is not at `~/Projects/Retro/6502-Tools`.

Only the files the tokenizer actually imports are vendored; the development
scripts around it stay in `6502-Tools`.

[tools]: https://github.com/thinkyhead/6502-Tools


## The emulator screen (remote-controlled atari800)

`AtariCode800: Show Emulator Screen` and `Run in Emulator Screen` show the Atari inside a VSCode
panel. They need an atari800 build with the remote-control interface (the `-rpc` option); a stock
atari800 will not work. Source and build notes: `~/Projects/Retro/Atari800-RPC` (`tools/rpc/README.md`
documents the wire protocol). Point `ataricode800.rpcEmulatorPath` at the binary, or place one at
`bin/<platform>-<arch>/atari800` inside the extension.

Platforms: no prebuilt binary ships yet, so `AtariCode800: Build Emulator (from source)` opens a
terminal that clones the source (default: the `rpc-fork` branch of https://github.com/thinkyhead/atari800;
settings `ataricode800.emulatorSource` / `emulatorBranch`, or a local folder),
runs `autogen.sh` / `configure` / `make`, and installs the result under the extension's global
storage (`bin/<platform>-<arch>/atari800`). Lookup order: `rpcEmulatorPath`, `bin/` inside the
extension, then that storage folder. It needs git, a C compiler, make, autoconf, automake, libtool
and SDL2 development files (macOS and Linux). Windows is not supported yet: the fork's `remote.c`
uses POSIX sockets, so it needs a Winsock port. The extension side is ready for it: Windows looks for
`atari800.exe` and `socketFor()` returns a loopback `tcp:127.0.0.1:PORT` endpoint, which `rpc.js`
understands (the emulator's `-rpc` option does not accept it yet).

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

## Project generator (New Atari Project)

`src/project.js` (pure, no `vscode`) generates a project: linker config, Makefile, hello-world source, and for
cartridges `tools/mkcar.py` (raw ROM -> .CAR with the 16-byte header atari800 wants). Targets: `xex` (boot/autorun
load file), `com` (same format, `.COM`, returns to DOS with RTS), `cart` (8K at $A000). Languages: `asm` (ca65 + ld65)
and `c` (cl65). `src/newproject.js` is the command (quick picks + folder dialog). The generated Makefile starts with
`# Generated by AtariCode800` and a `# ataricode800-output: build/NAME.ext` line; `asm.findProject()` uses those to
find the nearest generated project above the active file, and Build / Run then call `make` instead of the single-file
path. A Makefile without the marker is never touched.

Hard-won facts:

- The `atari` format in ld65 (`FILES { %O: format = atari; }  FORMATS { atari: runad = start; }`) writes the `$FFFF`
  header, every load-chunk header and the RUNAD ($02E0) chunk; no hand-built headers or `atari.lib` are needed for assembly.
- Cartridge option byte `$BFFD`: `$04` boots in atari800; cc65's default `$01` does not (C cart configs are patched to `$04`).
- A returning `.COM` shows BOOT ERROR in an emulator with no DOS: stop on its RTS to observe it (the test does).
- C projects copy cc65's stock `atari.cfg` / `atari-cart.cfg` into the project so the memory map is editable.
- `test/project.js` builds all six language/target combinations with the real tools and boots each in the RPC emulator,
  checking the picture in screen memory ($4000: four pixel values, top/bottom symmetric), that SDLST points at the
  display list ($3F00) and that the color registers cycle; a COM stops where it returns to DOS (`done` / `_exit`). Not done yet: MADS/atasm/dasm/llvm-mos toolchains, USR-string target, recommended-extension pack.

The default program is a GRAPHICS 7 (ANTIC mode $0D, 160x96, 4 colors) color-cycling tunnel: a display list copied into RAM
at $3F00, screen memory at $4000 (3840 bytes, 40 bytes/row; chosen so it does not cross a 4K boundary), a perspective
band table computed by the assembler (`.repeat`), and the four shadow color registers stepped 10 times a second (`STEP_FRAMES` = 6 video frames; hue drifts every fourth step,
brightness steps around the bands; 50 Hz PAL machines run 8.3 steps a second). A COM runs 40 steps, about four seconds, restores the OS display list and colors, and returns.
Booting takes a few real seconds in the emulator when not in turbo (the OS memory test), so wait before looking.

## Raw routines and binary-to-text (RAW target, Convert Binary to Data)

`scripts/bin2data.py FORMAT FILE` is the one converter: `carray`, `usr`, `data`, `hex`. Generated RAW projects carry a copy in
`tools/bin2data.py` (read from `scripts/` at generation time), and the *Convert Binary to Data* command runs the same file, so
`make usr` and the command agree. The usr string uses the atascii.py mapping (private-use U+E000+byte, U+E080+byte for inverse);
bytes `$22` (quote) and `$9B` (EOL) cannot be inside a literal and are reported with offsets - use data or hex for such code.
Long routines become `DIM C$(n)` plus `C$(LEN(C$)+1)="..."` appends of at most 90 characters (a logical line is 120).

RAW projects: `NAME.cfg` has one memory area at `%S` (default `$0600`, 256 bytes) with no file format, so the output has no header.
`make check` links the code again with `-S 0x0700` and compares: identical bytes means relocatable; any absolute reference to the
routine's own labels (JMP/JSR/LDA label) changes bytes and fails. The Makefile carries `# ataricode800-load: 0600`;
Run in Emulator Screen then starts BASIC, waits for READY (the OS clears memory while starting), and writes the bytes into memory
over the RPC socket (`Emulator.inject`) instead of loading a file, and tells the user how to call it.

Facts: USR pushes the argument count, then each argument high byte first, the first argument first; the result goes back in
FR0 ($D4/$D5). The BASIC left margin is 2, so the screen text starts at column 2 (match `/^\s*READY/`).
`test/bindata.js` checks every format decodes to the original bytes, builds a RAW project, rejects non-relocatable code, runs the
usr, data and hex variants in a real emulator (USR(21) = 42), checks that damaged DATA / hex lines are caught, and injects
the routine directly into memory. Not done: Sublime parity for the command (the Makefile route works in any editor), a PAL-aware demo.
