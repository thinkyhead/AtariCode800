/**
 * The emulator screen: a WebView that shows the running Atari and has
 * run/pause/step/reset controls, console keys, and keyboard or joystick input.
 *
 * The emulator itself (emulator.js) is headless; this module polls its frame
 * buffer and paints it into a <canvas> (media/screen.html).
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { Emulator, resolveBinary, socketFor } = require('./emulator');
const { keyboardAction, joystickState, JOY_KEYS } = require('./keymap');
const { encodeFrame, encodePalette } = require('./frame');
const dbg = require('./debug');
const basic = require('./basic');
const asm = require('./asm');

let panel = null;
let emu = null;
let timer = null;
let inflight = false;
let running = true;          // what the panel believes (Run vs Pause)
let needFrame = true;        // paint once more even while paused
let mode = 'keyboard';
const heldKeys = new Set();
const consolHeld = new Set();
let lastText = '';
let stateTimer = null;
let statePolling = false;
let epoch = 0;               // bumped by every user command; stale state polls are discarded
let lastReason = 'pause';
let memStart = 0x0600;
let pendingWant = null;      // launch request waiting for the panel's 'ready'

const cfg = (k, d) => vscode.workspace.getConfiguration('ataricode800').get(k, d);

function workspaceKey() {
  const f = vscode.workspace.workspaceFolders;
  return f && f.length ? f[0].uri.fsPath : 'default';
}

function post(msg) { if (panel) panel.webview.postMessage(msg); }

function noEmulatorMessage() {
  return 'AtariCode800: the emulator screen needs an atari800 build with the remote-control '
    + 'interface. Run "AtariCode800: Build Emulator" or set "ataricode800.rpcEmulatorPath" to such a build.';
}

/** Start (or restart) the emulator if it is not running with the wanted options. */
async function ensureEmulator(context, want) {
  const binary = resolveBinary(cfg('rpcEmulatorPath', ''), context.extensionPath, context.globalStorageUri && context.globalStorageUri.fsPath);
  if (!binary) {
    vscode.window.showErrorMessage(noEmulatorMessage());
    return false;
  }
  if (!emu || emu.binary !== binary) {
    if (emu) await emu.stop();
    emu = new Emulator({ binary, socketPath: socketFor(workspaceKey()) });
    emu.on('exit', (info) => {
      stopPolling();
      post({ type: 'state', running: false, text: `Emulator exited (code ${info.code}).` });
    });
  }
  const o = emu.options;
  const same = emu.running && o && !!o.basic === !!want.basic;
  if (same && want.inject) { await injectRoutine(want.inject, false); return true; }
  if (same && !want.program) return true;
  if (same && want.program) {                         // reuse: just load the program
    await emu.load(want.program);
    afterLoad();
    return true;
  }
  const model = String(cfg('emulatorModel', '-atari')).trim();
  post({ type: 'status', text: 'Starting emulator...' });
  try {
    await emu.start({
      model: model || undefined,
      basic: !!want.basic,
      turbo: !!cfg('turbo', false),
      program: want.program,
    });
  } catch (e) {
    vscode.window.showErrorMessage(`AtariCode800: could not start the emulator: ${e.message}`);
    return false;
  }
  await sendPalette();
  afterLoad();
  if (want.inject) await injectRoutine(want.inject, true);
  return true;
}

/**
 * Put a raw routine straight into emulated memory (no file loading) and say how to call it.
 * A freshly started emulator is still clearing memory, so wait for the READY prompt first.
 */
async function injectRoutine(inj, fresh) {
  try {
    if (fresh) {
      post({ type: 'status', text: 'Waiting for BASIC...' });
      await emu.waitForReady();
    }
    const bytes = fs.readFileSync(inj.file);
    await emu.inject(inj.addr, bytes);
    const hex = inj.addr.toString(16).toUpperCase().padStart(4, '0');
    post({ type: 'status', text: `Loaded ${bytes.length} bytes at $${hex} (${inj.addr}). Try: PRINT USR(${inj.addr})  -  add arguments after the address.` });
    await refreshMem();
  } catch (e) {
    post({ type: 'status', text: `Could not load the routine: ${e.message}` });
  }
}

function afterLoad() {
  running = true;
  needFrame = true;
  startPolling();
  post({ type: 'state', running: true, text: 'Running' });
}

async function sendPalette() {
  try {
    const pal = await emu.palette();
    post(encodePalette(pal));
  } catch (e) { /* retry on the next frame */ }
}

// ---- frame polling ------------------------------------------------------
function startPolling() {
  stopPolling();
  const fps = Math.max(5, Math.min(60, Number(cfg('screenRefreshRate', 30)) || 30));
  timer = setInterval(tick, Math.round(1000 / fps));
  stateTimer = setInterval(pollState, 250);
}

function stopPolling() {
  if (timer) clearInterval(timer);
  if (stateTimer) clearInterval(stateTimer);
  timer = null;
  stateTimer = null;
}

/** Notice when the machine stops or starts on its own (a breakpoint, a finished step). */
async function pollState() {
  if (!panel || !emu || !emu.running || statePolling) return;
  statePolling = true;
  const mine = epoch;
  try {
    const st = await emu.state();
    if (mine !== epoch) return;                       // a command ran meanwhile: reply is stale
    lastReason = st.reason;
    if (st.paused && running) {
      running = false;
      needFrame = true;
      post({ type: 'state', running: false, text: `Stopped (${st.reason})` });
      await refreshDebug();
    } else if (!st.paused && !running) {
      running = true;
      post({ type: 'state', running: true, text: 'Running' });
      post({ type: 'debugClear' });
    }
  } catch (e) { /* emulator went away; the 'exit' handler reports it */ } finally {
    statePolling = false;
  }
}

/** Re-read the memory page alone (cheap; usable while the machine runs). */
async function refreshMem() {
  if (!panel || !emu || !emu.running) return;
  const mem = await emu.dump(memStart, 128);
  post({ type: 'mem', mem: { start: memStart.toString(16).toUpperCase().padStart(4, '0'), rows: dbg.hexRows(mem, memStart) } });
}

/** Write bytes at addr. Allowed while running (that is the point: edit a live display). */
async function pokeBytes(addr, value) {
  const a = dbg.parseAddr(addr);
  const bytes = dbg.parseBytes(value);
  if (a === null || bytes === null) { post({ type: 'status', text: `Cannot poke: need a hex address and hex bytes (${addr} = ${value})` }); return; }
  if (a + bytes.length > 0x10000) { post({ type: 'status', text: 'Cannot poke past $FFFF' }); return; }
  await emu.poke(a, bytes);
  if (running) await refreshMem(); else await refreshDebug();
}

/** Edit a CPU register or toggle a flag. Only meaningful while the machine is stopped. */
async function editRegister(reg, value) {
  if (running) { post({ type: 'status', text: 'Pause first: registers can only be edited while stopped' }); return; }
  const v = dbg.parseRegValue(reg, value);
  if (v === null) { post({ type: 'status', text: `Cannot set ${reg}: ${reg === 'PC' ? '1-4' : '1-2'} hex digits` }); return; }
  await emu.setReg(reg, v);
  await refreshDebug();
}

/** Registers, code at PC, breakpoints and a memory page for the Debug pane. */
async function refreshDebug() {
  if (!panel || !emu || !emu.running) return;
  try {
    const regs = await emu.regs();
    const pc = parseInt(regs.PC, 16);
    const [disasm, bps, mem] = await Promise.all([
      emu.disasm(pc, 14), emu.breakpoints(), emu.dump(memStart, 128)]);
    post({
      type: 'debug', regs, disasm, bps,
      mem: { start: memStart.toString(16).toUpperCase().padStart(4, '0'), rows: dbg.hexRows(mem, memStart) },
    });
  } catch (e) { /* retry on the next stop */ }
}

/** mode: 'toggle' (click in the code), 'add', or 'remove'. */
async function setBreakpoint(addr, mode) {
  const a = dbg.parseAddr(addr);
  if (a === null) { post({ type: 'status', text: `Not a hex address: ${addr}` }); return; }
  const have = (await emu.breakpoints()).includes(a.toString(16).toUpperCase().padStart(4, '0'));
  if (mode === 'remove' || (mode === 'toggle' && have)) await emu.bpRemove(a);
  else if (!have) await emu.bpAdd(a);
}

async function tick() {
  if (inflight || !panel || !emu || !emu.running) return;
  if (!running && !needFrame) return;
  inflight = true;
  try {
    const f = await emu.screen();
    post(encodeFrame(f));
    if (!running) {
      needFrame = false;
      await reportState();
    }
  } catch (e) {
    /* emulator went away; the 'exit' handler reports it */
  } finally {
    inflight = false;
  }
}

async function reportState() {
  try {
    const r = await emu.regs();
    lastText = `Paused (${lastReason})  PC=${r.PC} A=${r.A} X=${r.X} Y=${r.Y} S=${r.S} P=${r.P} ${r.flags}`;
  } catch (e) { return; }
  post({ type: 'state', running: false, text: lastText });
}

// ---- messages from the panel -------------------------------------------
async function onMessage(context, m) {
  if (m.type === 'ready') {
    const want = pendingWant || { basic: true };
    pendingWant = null;
    if (!emu || !emu.running || want.program) await ensureEmulator(context, want);
    else { await sendPalette(); needFrame = true; post({ type: 'state', running, text: running ? 'Running' : lastText }); }
    return;
  }
  if (!emu || !emu.running) return;
  try {
    switch (m.type) {
      case 'run':
        epoch++;
        await emu.run(); running = true;
        post({ type: 'state', running: true, text: 'Running' });
        post({ type: 'debugClear' });
        break;
      case 'pause':
        epoch++;
        await emu.pause(); running = false; needFrame = true; lastReason = 'pause';
        await refreshDebug();
        break;
      case 'step':
        epoch++;
        await emu.step(1);
        await emu.waitPaused();                       // the step finishes on the next frame
        running = false; needFrame = true; lastReason = 'step';
        await refreshDebug();
        break;
      case 'reset':
        epoch++;
        await emu.reset(m.kind === 'cold' ? 'cold' : 'warm'); needFrame = true;
        if (!running) { await emu.waitPaused().catch(() => {}); await refreshDebug(); }
        break;
      case 'poke': await pokeBytes(m.addr, m.value); break;
      case 'setreg': await editRegister(m.reg, m.value); break;
      case 'flag': {
        if (running) { post({ type: 'status', text: 'Pause first: flags can only be edited while stopped' }); break; }
        const regs = await emu.regs();
        await editRegister('P', dbg.toggleFlag(parseInt(regs.P, 16), m.index).toString(16));
        break;
      }
      case 'bpToggle': await setBreakpoint(m.addr, 'toggle'); await refreshDebug(); break;
      case 'bpAdd': await setBreakpoint(m.addr, 'add'); await refreshDebug(); break;
      case 'bpRemove': await setBreakpoint(m.addr, 'remove'); await refreshDebug(); break;
      case 'bpClear': await emu.bpClear(); await refreshDebug(); break;
      case 'memGoto': {
        const a = dbg.parseAddr(m.addr);
        if (a === null) { post({ type: 'status', text: `Not a hex address: ${m.addr}` }); break; }
        memStart = (a + (m.delta || 0)) & 0xffff;
        await refreshDebug();
        break;
      }
      case 'mode':
        mode = m.mode === 'joystick' ? 'joystick' : 'keyboard';
        heldKeys.clear();
        await emu.joy(0, 'off', false);
        break;
      case 'consol':
        if (m.down) consolHeld.add(m.key); else consolHeld.delete(m.key);
        await emu.consol([...consolHeld]);
        break;
      case 'keydown': await onKey(m, true); break;
      case 'keyup': await onKey(m, false); break;
      case 'blur': heldKeys.clear(); if (mode === 'joystick') await emu.joy(0, 'off', false); break;
      default: break;
    }
  } catch (e) {
    post({ type: 'status', text: e.message });
  }
}

async function onKey(m, down) {
  if (mode === 'joystick') {
    if (!JOY_KEYS.has(m.key)) return;
    if (down) heldKeys.add(m.key); else heldKeys.delete(m.key);
    const j = joystickState(heldKeys);
    await emu.joy(0, j.dir, j.fire);
    return;
  }
  if (!down || (m.repeat && m.key.length > 1)) return;   // act on key-down only
  const a = keyboardAction(m);
  if (!a) return;
  if (a.kind === 'type') await emu.type(a.text);
  else await emu.key(a.hex);
}

// ---- panel lifecycle ----------------------------------------------------
function html(webview, context) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const file = path.join(context.extensionPath, 'media', 'screen.html');
  return fs.readFileSync(file, 'utf8')
    .replace(/\{\{NONCE\}\}/g, nonce)
    .replace(/\{\{CSP_SOURCE\}\}/g, webview.cspSource);
}

function open(context) {
  if (panel) { panel.reveal(vscode.ViewColumn.Beside, true); return panel; }
  panel = vscode.window.createWebviewPanel('ataricode800.screen', 'Atari Emulator',
    vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
  panel.webview.html = html(panel.webview, context);
  panel.webview.onDidReceiveMessage((m) => onMessage(context, m), null, context.subscriptions);
  panel.onDidDispose(() => {
    panel = null;
    stopPolling();
    heldKeys.clear();
    consolHeld.clear();
    if (emu) emu.stop();
  }, null, context.subscriptions);
  return panel;
}

/** Build the active file and run it in the panel. */
async function runInPanel(context) {
  const ed = vscode.window.activeTextEditor;
  if (!ed) { vscode.window.showErrorMessage('AtariCode800: open a file to run first.'); return; }
  const lang = ed.document.languageId;
  let program, wantBasic;
  if (lang === 'ataribasic') {
    program = await basic.buildCurrent(context, { quiet: true });
    wantBasic = true;
  } else if (lang === 'asm6502' || lang === 'c' || asm.findProject(ed.document.fileName)) {
    program = await asm.build();
    wantBasic = false;
  } else {
    vscode.window.showErrorMessage('AtariCode800: run works on Atari BASIC, 6502 assembly or C files.');
    return;
  }
  if (!program) return;
  // A raw routine is not a program: put it into memory at its address and leave BASIC at the prompt.
  const proj = lang === 'ataribasic' ? null : asm.findProject(ed.document.fileName);
  const want = proj && proj.load !== null
    ? { basic: true, inject: { addr: proj.load, file: program } }
    : { basic: wantBasic, program };
  const wasOpen = !!panel;
  open(context);
  if (wasOpen) await ensureEmulator(context, want);
  else pendingWant = want;                            // the panel asks for it when ready
}

function dispose() {
  stopPolling();
  if (emu) emu.stop();
}

module.exports = { open, runInPanel, dispose };
