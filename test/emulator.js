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
const { Emulator, resolveBinary, socketFor, bundledBinary, binaryName } = require('../src/emulator');
const { encodeFrame, encodePalette } = require('../src/frame');
const dbg = require('../src/debug');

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

// --- 1c. debug pane parsing ------------------------------------------------
console.log('debug parsing');
{
  const st = dbg.parseState('paused reason=breakpoint frame=812');
  check('parseState paused', st.paused === true && st.reason === 'breakpoint' && st.frame === 812);
  check('parseState running', dbg.parseState('running reason=none frame=3').paused === false);
  const d = dbg.parseDisasm('2000: A9 05     LDA #$05\n2002: 8D 00 06  STA $0600\n2005: E8        INX\n2006: DE 00 20  DEC $2000,X\n');
  check('parseDisasm 1/2/3-byte lines', d.length === 4 && d[0].text === 'LDA #$05' && d[1].bytes === '8D 00 06' && d[2].text === 'INX', JSON.stringify(d.map((x) => x.text)));
  check('parseDisasm hex-like mnemonic (DEC) is not eaten as bytes', d[3].text === 'DEC $2000,X' && d[3].bytes === 'DE 00 20');
  check('parseBreakpoints', JSON.stringify(dbg.parseBreakpoints('2 breakpoints: 2000 2005')) === '["2000","2005"]'
    && dbg.parseBreakpoints('no breakpoints').length === 0);
  const rows = dbg.hexRows(Buffer.from([0x41, 0x42, 0x00, 0xc1]), 0x0600, 2);
  check('hexRows', rows.length === 2 && rows[0].addr === '0600' && rows[0].ascii === 'AB' && rows[1].bytes.join(' ') === '00 C1' && rows[1].ascii === '.A');
  check('parseAddr', dbg.parseAddr('$0600') === 0x600 && dbg.parseAddr('0x2000') === 0x2000 && dbg.parseAddr('zz') === null && dbg.parseAddr('12345') === null);
}

console.log('debug editing');
{
  check('parseBytes', JSON.stringify(dbg.parseBytes('A9 05')) === '[169,5]' && JSON.stringify(dbg.parseBytes('$a9,$05')) === '[169,5]'
    && dbg.parseBytes('') === null && dbg.parseBytes('100') === null && dbg.parseBytes('g1') === null);
  check('parseRegValue widths', dbg.parseRegValue('PC', '2000') === 0x2000 && dbg.parseRegValue('pc', 'F6E2') === 0xf6e2
    && dbg.parseRegValue('A', 'ff') === 255 && dbg.parseRegValue('A', '100') === null && dbg.parseRegValue('Q', '1') === null
    && dbg.parseRegValue('PC', '12345') === null);
  check('toggleFlag flips one flag and keeps bit 5', dbg.toggleFlag(0x34, 6) === 0x36 && dbg.toggleFlag(0x36, 6) === 0x34
    && dbg.toggleFlag(0x20, 0) === 0xa0 && dbg.toggleFlag(0x00, 7) === 0x21);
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
  const be = require('../src/buildemu');
  check('socketFor: unix path vs windows tcp', socketFor('x', 'darwin').endsWith('.sock') && /^tcp:127\.0\.0\.1:\d{5}$/.test(socketFor('x', 'win32')));
  check('windows port in dynamic range', (() => { const n = Number(socketFor('y', 'win32').split(':')[2]); return n >= 49152 && n <= 65535; })());
  check('bundledBinary: .exe only on win32', bundledBinary('/r', 'win32', 'x64').endsWith('win32-x64/atari800.exe') || bundledBinary('/r', 'win32', 'x64').endsWith('win32-x64\\atari800.exe'));
  check('bundledBinary: linux', /linux-arm64.atari800$/.test(bundledBinary('/r', 'linux', 'arm64')));
  check('resolveBinary: finds a self-built binary in storage', (() => {
    const st = fs.mkdtempSync(path.join(require('os').tmpdir(), 'a8st-'));
    const d = be.builtDir(st); fs.mkdirSync(d, { recursive: true });
    const f = path.join(d, binaryName()); fs.writeFileSync(f, '#!/bin/sh\n', { mode: 0o755 });
    return resolveBinary('', null, st) === f;
  })());
  const sc = be.buildScript({ source: "/a b/it's", workDir: '/w', destDir: '/d' });
  check('buildScript quotes paths and builds', sc.includes("SRC='/a b/it'\\''s'") && /\.\/configure/.test(sc) && /make -j/.test(sc));
  check('Windows build reports unsupported', !!be.unsupportedReason('win32') && be.unsupportedReason('linux') === null);
  check('buildEmulator command declared and registered', declared.has('ataricode800.buildEmulator') && registered.has('ataricode800.buildEmulator'));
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

    // --- state / disassembly / breakpoints (the Debug pane's data)
    await emu.pause();
    check('state paused after pause', (await emu.state()).paused);
    await emu.rpc.ok('poke D40E 00');
    await emu.rpc.ok('poke 2000 A9 05 8D 00 06 E8 4C 00 20');
    await emu.rpc.ok('setreg P 34');
    await emu.rpc.ok('setpc 2000');
    await emu.step(1);
    const afterStep = await emu.waitPaused();
    check('waitPaused returns after step with reason=step', afterStep.reason === 'step', JSON.stringify(afterStep));
    const dis = await emu.disasm(0x2000, 4);
    check('disasm parses real output', dis.map((x) => x.text).join('|') === 'LDA #$05|STA $0600|INX|JMP $2000', dis.map((x) => x.text).join('|'));
    await emu.bpAdd(0x2005);
    check('bp list after add', (await emu.breakpoints()).join() === '2005');
    await emu.bpAdd(0x2005);
    check('adding an existing bp is idempotent', (await emu.breakpoints()).length === 1);
    await emu.run();
    await sleep(500);
    const hit = await emu.state();
    check('stops by itself at the breakpoint (the old out-of-step case)', hit.paused && hit.reason === 'breakpoint', JSON.stringify(hit));
    check('PC is at the breakpoint', (await emu.regs()).PC === '2005');
    await emu.bpRemove(0x2005);
    check('bp list after remove', (await emu.breakpoints()).length === 0);
    const mem = await emu.dump(0x2000, 9);
    check('dump matches poked code', mem.toString('hex') === 'a9058d0006e84c0020');
    await emu.run(); await sleep(300);
    check('state running after run', !(await emu.state()).paused);

    // Regression: with interrupts ENABLED a breakpoint used to read PC=E791 (the OS NMI entry),
    // because the rest of the frame still delivered the vertical-blank NMI after the stop.
    await emu.pause();
    await emu.rpc.ok('poke D40E 40');                       // NMIEN: enable VBI
    await emu.rpc.ok('poke 2000 E8 E8 E8 4C 00 20');
    await emu.rpc.ok('setreg P 30'); await emu.rpc.ok('setpc 2000');
    await emu.bpClear(); await emu.bpAdd(0x2002);
    let allAtBp = true; const seen = [];
    for (let i = 0; i < 6; i++) {
      await emu.run(); await sleep(250);
      const st = await emu.state(), pc = (await emu.regs()).PC;
      seen.push(st.reason + '@' + pc);
      if (!(st.paused && st.reason === 'breakpoint' && pc === '2002')) allAtBp = false;
      await emu.rpc.ok('setpc 2000');
    }
    check('breakpoint with NMI enabled stops AT the breakpoint, not in the OS handler', allAtBp, seen.join(' '));
    await emu.bpClear(); await emu.rpc.ok('poke D40E 00');

    // Regression: several breakpoints used to be ANDed (PC==a AND PC==b), so none ever fired.
    await emu.pause();
    await emu.rpc.ok('poke D40E 00');
    await emu.rpc.ok('poke 2000 E8 E8 E8 E8 4C 00 20');
    await emu.bpClear();
    for (const a of [0x2001, 0x2003, 0x2002]) await emu.bpAdd(a);
    check('three breakpoints listed', (await emu.breakpoints()).slice().sort().join() === '2001,2002,2003');
    const order = [];
    await emu.rpc.ok('setpc 2000'); await emu.rpc.ok('setreg P 30');
    for (let i = 0; i < 3; i++) {
      await emu.run(); await sleep(250);
      const st = await emu.state();
      order.push(st.reason + '@' + (await emu.regs()).PC);
    }
    check('each of several breakpoints fires in turn', order.join() === 'breakpoint@2001,breakpoint@2002,breakpoint@2003', order.join());
    await emu.bpRemove(0x2002);
    check('remove one of several', (await emu.breakpoints()).slice().sort().join() === '2001,2003');
    await emu.rpc.ok('setpc 2000');
    await emu.run(); await sleep(250); await emu.run(); await sleep(250);
    check('after removal the middle one is skipped', (await emu.regs()).PC === '2003');
    await emu.bpRemove(0x2001); await emu.bpRemove(0x2003);
    check('all removed', (await emu.breakpoints()).length === 0);
    for (let i = 0; i < 25; i++) await emu.bpAdd(0x3000 + i);
    check('25 breakpoints fit', (await emu.breakpoints()).length === 25);
    await emu.bpClear();

    // --- editing memory and registers (what the Debug pane's click-to-edit sends)
    await emu.pause();
    await emu.poke(0x0600, [0xde, 0xad, 0xbe, 0xef]);
    check('poke writes bytes', (await emu.dump(0x0600, 4)).toString('hex') === 'deadbeef');
    await emu.poke(0x0601, [0x12]);
    check('poke one byte inside', (await emu.dump(0x0600, 4)).toString('hex') === 'de12beef');
    await emu.setReg('A', 0x7e); await emu.setReg('X', 0x01); await emu.setReg('Y', 0xff); await emu.setReg('PC', 0x2468); await emu.setReg('P', 0x35);
    const er = await emu.regs();
    check('setReg A/X/Y/PC/P read back', er.A === '7E' && er.X === '01' && er.Y === 'FF' && er.PC === '2468' && er.P === '35', JSON.stringify(er));
    await emu.setReg('P', dbg.toggleFlag(0x35, 6));
    check('flag toggle (Z) read back', (await emu.regs()).P === '37');
    // an edited flag must affect execution, not only the readback
    await emu.poke(0x3000, [0x69, 0x00]);                    // ADC #$00
    await emu.setReg('A', 5); await emu.setReg('P', 0x31); await emu.setReg('PC', 0x3000);   // carry set
    await emu.step(1); await emu.waitPaused();
    check('edited carry flag is used by ADC (5+0+1 = 6)', (await emu.regs()).A === '06', JSON.stringify(await emu.regs()));
    // poking while running: a display list can be edited live
    await emu.rpc.ok('poke D40E 00');
    await emu.rpc.ok('poke 2000 4C 00 20');                  // JMP * idle loop
    await emu.setReg('PC', 0x2000); await emu.setReg('P', 0x30);
    await emu.run(); await sleep(200);
    await emu.poke(0x0610, [0x42, 0x43]);
    await sleep(100);
    check('poke while running lands', (await emu.dump(0x0610, 2)).toString('hex') === '4243' && !(await emu.state()).paused);
    await emu.pause();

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
