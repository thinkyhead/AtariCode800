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
let pendingWant = null;      // launch request waiting for the panel's 'ready'

const cfg = (k, d) => vscode.workspace.getConfiguration('ataricode800').get(k, d);

function workspaceKey() {
  const f = vscode.workspace.workspaceFolders;
  return f && f.length ? f[0].uri.fsPath : 'default';
}

function post(msg) { if (panel) panel.webview.postMessage(msg); }

function noEmulatorMessage() {
  return 'AtariCode800: the emulator screen needs an atari800 build with the remote-control '
    + 'interface. Set "ataricode800.rpcEmulatorPath" to that build.';
}

/** Start (or restart) the emulator if it is not running with the wanted options. */
async function ensureEmulator(context, want) {
  const binary = resolveBinary(cfg('rpcEmulatorPath', ''), context.extensionPath);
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
  return true;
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
}

function stopPolling() {
  if (timer) clearInterval(timer);
  timer = null;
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
    lastText = `Paused  PC=${r.PC} A=${r.A} X=${r.X} Y=${r.Y} S=${r.S} P=${r.P} ${r.flags}`;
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
      case 'run': await emu.run(); running = true; post({ type: 'state', running: true, text: 'Running' }); break;
      case 'pause': await emu.pause(); running = false; needFrame = true; break;
      case 'step': await emu.step(1); running = false; needFrame = true; break;
      case 'reset': await emu.reset(m.kind === 'cold' ? 'cold' : 'warm'); needFrame = true; break;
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
  } else if (lang === 'asm6502' || lang === 'c') {
    program = await asm.build();
    wantBasic = false;
  } else {
    vscode.window.showErrorMessage('AtariCode800: run works on Atari BASIC, 6502 assembly or C files.');
    return;
  }
  if (!program) return;
  const wasOpen = !!panel;
  open(context);
  if (wasOpen) await ensureEmulator(context, { basic: wantBasic, program });
  else pendingWant = { basic: wantBasic, program };   // the panel asks for it when ready
}

function dispose() {
  stopPolling();
  if (emu) emu.stop();
}

module.exports = { open, runInPanel, dispose };
