/**
 * Tests for the emulator screen plumbing (no VSCode needed).
 *
 *   - keymap: codes match atari800's akey.h (when the emulator source is present)
 *   - rpc client: framing across split/merged chunks and binary bodies
 *   - panel html + command registration are consistent
 *   - live: drive a real RPC-enabled atari800 (skipped if no build is found)
 *
 * Run:  node test/emulator.js        (ATARI800_RPC_BIN overrides the binary)
 */
'use strict';

const Module = require('module');
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let failures = 0;
const check = (label, ok, detail) => {
  console.log((ok ? '  OK   ' : '  FAIL ') + label + (detail ? '  ' + detail : ''));
  if (!ok) failures++;
};
const skip = (label, why) => console.log('  SKIP ' + label + (why ? '  (' + why + ')' : ''));

// stub `vscode` so screen.js / basic.js / asm.js can be loaded
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') {
    return {
      workspace: { getConfiguration: () => ({ get: (k, d) => d }), workspaceFolders: [] },
      window: {}, ViewColumn: { Beside: 2 }, commands: { registerCommand: () => ({}) },
    };
  }
  return origLoad.apply(this, [request, parent, isMain]);
};

const { RpcClient } = require('../src/rpc');
const { keyboardAction, joystickState, LETTER, SPECIAL } = require('../src/keymap');
const { Emulator, resolveBinary, socketFor } = require('../src/emulator');
const { encodeFrame, encodePalette } = require('../src/frame');

// --- 1. keymap -----------------------------------------------------------
console.log('keymap');
check('printable -> type', JSON.stringify(keyboardAction({ key: 'A' })) === '{"kind":"type","text":"A"}');
check('backslash is escaped for the wire', keyboardAction({ key: '\\' }).text === '\\\\');
check('Enter -> RETURN 0C', keyboardAction({ key: 'Enter' }).hex === '0C');
check('Ctrl+C -> 92 (CTRL|c)', keyboardAction({ key: 'c', ctrlKey: true }).hex === '92');
check('unmapped key ignored', keyboardAction({ key: 'Shift' }) === null);
check('joystick diagonal + fire',
  JSON.stringify(joystickState(new Set(['ArrowUp', 'ArrowLeft', ' ']))) === '{"dir":"ul","fire":true}');
check('joystick idle', JSON.stringify(joystickState(new Set())) === '{"dir":"c","fire":false}');

const akey = path.join(process.env.HOME, 'Projects', 'Retro', 'Atari800-RPC', 'src', 'akey.h');
if (fs.existsSync(akey)) {
  const src = fs.readFileSync(akey, 'utf8');
  const def = (n) => {
    const m = new RegExp('#define\\s+' + n + '\\s+(0x[0-9a-fA-F]+)\\b').exec(src);
    return m ? parseInt(m[1], 16) : null;
  };
  let bad = [];
  for (const [ch, code] of Object.entries(LETTER)) if (def('AKEY_' + ch) !== code) bad.push(ch);
  check('letter codes match akey.h', bad.length === 0, bad.join(','));
  const names = { Enter: 'RETURN', Backspace: 'BACKSPACE', Escape: 'ESCAPE', Tab: 'TAB', Delete: 'DELETE_CHAR',
    ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT', F1: 'F1', F2: 'F2', F3: 'F3', F4: 'F4' };
  bad = [];
  for (const [k, n] of Object.entries(names)) if (def('AKEY_' + n) !== parseInt(SPECIAL[k], 16)) bad.push(k);
  check('special key codes match akey.h', bad.length === 0, bad.join(','));
} else {
  skip('akey.h cross-check', 'emulator source not found');
}

// --- 1b. wire format survives JSON (the panel must not depend on Buffer serialization)
console.log('frame wire format');
{
  const pix = Buffer.from(Array.from({ length: 336 * 240 }, (_, i) => i % 251));
  const wire = JSON.parse(JSON.stringify(encodeFrame({ width: 336, height: 240, pixels: pix })));
  check('frame pixels are a string after JSON', typeof wire.pixels === 'string');
  check('frame round-trips byte for byte', Buffer.compare(Buffer.from(wire.pixels, 'base64'), pix) === 0);
  const pal = Buffer.from(Array.from({ length: 768 }, (_, i) => i & 255));
  const pw = JSON.parse(JSON.stringify(encodePalette(pal)));
  check('palette round-trips', typeof pw.data === 'string' && Buffer.compare(Buffer.from(pw.data, 'base64'), pal) === 0);
}

// --- 2. rpc framing ------------------------------------------------------
async function framing() {
  console.log('rpc client framing');
  const sock = path.join(os.tmpdir(), `a8fake-${process.pid}.sock`);
  try { fs.unlinkSync(sock); } catch (e) { /* none */ }
  const binary = Buffer.from([10, 10, 0, 255, 10, 65]);          // contains newlines
  const server = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line === 'ping') c.write('ok\n4\npong');
        else if (line === 'split') {                              // header and body in dribs
          c.write('ok 3'); setTimeout(() => c.write('36 2\n'), 10);
          setTimeout(() => c.write(Buffer.concat([Buffer.from('6\n'), binary])), 20);
        } else if (line === 'two') c.write('ok\n1\nAok\n1\nB');   // two replies, one write
        else if (line === 'bad') c.write('err\n9\nno good !');
      }
    });
  });
  await new Promise((r) => server.listen(sock, r));
  const rpc = new RpcClient(sock);
  await rpc.connect();
  check('ping', (await rpc.ok('ping')).toString() === 'pong');
  const s = await rpc.request('split');
  check('status line carries extra fields', s.status === 'ok 336 2' || s.status.startsWith('ok 3'), s.status);
  check('binary body with newlines intact', Buffer.compare(s.body, binary) === 0);
  const [a, b] = await Promise.all([rpc.ok('two'), rpc.ok('two')]);
  check('merged replies stay in order', a.toString() === 'A' && b.toString() === 'B');
  let threw = false;
  try { await rpc.ok('bad'); } catch (e) { threw = /no good/.test(e.message); }
  check('err reply rejects with its message', threw);
  rpc.close();
  server.close();
}

// --- 3. static consistency ----------------------------------------------
function staticChecks() {
  console.log('panel + registration');
  const html = fs.readFileSync(path.join(ROOT, 'media', 'screen.html'), 'utf8');
  check('html has canvas', /<canvas id="screen"/.test(html));
  check('html uses CSP placeholders', html.includes('{{NONCE}}') && html.includes('{{CSP_SOURCE}}'));
  check('html loads nothing remote', !/https?:\/\//.test(html));
  check('every inline script/style carries the nonce',
    (html.match(/<(script|style)\b[^>]*>/g) || []).every((t) => t.includes('nonce="{{NONCE}}"')));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const declared = new Set(pkg.contributes.commands.map((c) => c.command));
  const ext = fs.readFileSync(path.join(ROOT, 'src', 'extension.js'), 'utf8');
  const registered = new Set([...ext.matchAll(/reg\('([^']+)'/g)].map((m) => m[1]));
  for (const c of ['ataricode800.screen', 'ataricode800.runInPanel']) {
    check(`${c} declared and registered`, declared.has(c) && registered.has(c));
  }
  check('rpcEmulatorPath setting declared', !!pkg.contributes.configuration.properties['ataricode800.rpcEmulatorPath']);
  check('screen.js loads (stubbed vscode)', typeof require('../src/screen').open === 'function');
  check('socketFor is short enough for a UNIX socket', socketFor('/a/b/c').length < 100);
  check('resolveBinary: missing -> null', resolveBinary('/nonexistent/atari800', ROOT) === null);
}

// --- 4. live emulator ----------------------------------------------------
async function live() {
  console.log('live emulator');
  const bin = process.env.ATARI800_RPC_BIN
    || path.join(process.env.HOME, 'Projects', 'Retro', 'Atari800-RPC', 'src', 'atari800');
  if (!resolveBinary(bin, null)) { skip('live tests', 'no RPC-enabled atari800 at ' + bin); return; }
  const sockPath = socketFor('test-' + process.pid);
  const emu = new Emulator({ binary: bin, socketPath: sockPath });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    await emu.start({ model: '-xl', basic: true, turbo: true });
    check('started and running', emu.running);
    await emu.run(240); await sleep(1200);
    const f = await emu.screen();
    check('screen 336x240', f.width === 336 && f.height === 240 && f.pixels.length === 336 * 240);
    check('screen is not blank', new Set(f.pixels).size > 1);
    check('palette 768 bytes', (await emu.palette()).length === 768);

    // typing through the keymap: "? 6*7" RETURN -> 42 appears in screen memory
    for (const ch of '? 6*7') await emu.type(keyboardAction({ key: ch }).text);
    await emu.key(keyboardAction({ key: 'Enter' }).hex);
    await emu.run(120); await sleep(1500);
    await emu.pause(); await sleep(200);
    const savmsc = parseInt((await emu.peek(0x58, 1)), 16) | (parseInt(await emu.peek(0x59, 1), 16) << 8);
    const screenMem = (await emu.peek(savmsc, 0x3c0)).split(' ').map((h) => parseInt(h, 16));
    const has = (codes) => screenMem.some((_, i) => codes.every((c, j) => screenMem[i + j] === c));
    check('typed "? 6*7" shows 42', has([0x14, 0x12]));
    const r = await emu.regs();
    check('regs parse', /^[0-9A-F]{4}$/.test(r.PC) && r.flags.length === 6, r.PC + ' ' + r.flags);

    // run a tokenized BASIC program through `load`
    const py = path.join(ROOT, 'python', 'basic.py');
    const ulst = path.join(os.tmpdir(), 'a8ext.ulst');
    const bas = path.join(os.tmpdir(), 'A8EXT.BAS');
    fs.writeFileSync(ulst, '10 POKE 1536,123\n20 GOTO 20\n');
    try { fs.unlinkSync(bas); } catch (e) { /* none */ }
    cp.spawnSync('python3', ['-B', py, ulst, '-o', bas], { cwd: path.dirname(py) });
    if (fs.existsSync(bas)) {
      await emu.load(bas);
      await emu.run(); await sleep(2500);
      await emu.pause(); await sleep(200);
      check('BASIC .BAS ran via load (POKE 1536,123)', (await emu.peek(0x600, 1)).toUpperCase() === '7B',
        await emu.peek(0x600, 1));
    } else skip('BASIC load', 'tokenizer produced no .BAS');

    // process death is reported
    const exited = new Promise((res) => emu.once('exit', res));
    emu.proc.kill('SIGKILL');
    const info = await Promise.race([exited, sleep(3000).then(() => null)]);
    check('exit event fires when the emulator dies', !!info);
    check('running is false afterwards', !emu.running);
  } catch (e) {
    check('live run', false, e.stack || String(e));
  } finally {
    await emu.stop();
  }
  check('socket cleaned up', !fs.existsSync(sockPath));
  const left = cp.spawnSync('pgrep', ['-f', sockPath]).stdout.toString().trim();
  check('no emulator process left', left === '');
}

(async () => {
  await framing();
  staticChecks();
  await live();
  console.log(failures ? `\n${failures} FAILURE(S)` : '\nall emulator checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
