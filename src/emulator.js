/**
 * Owns a headless atari800 (the `-rpc` build) and its control connection.
 *
 * One emulator per window. It is started with SDL's dummy video/audio drivers
 * (the picture is drawn by the screen panel, not by the emulator), and
 * controlled over a UNIX socket via rpc.js.
 *
 * Pure Node (no `vscode`), so it can be tested headlessly.
 */

'use strict';

const cp = require('child_process');
const crypto = require('crypto');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { RpcClient } = require('./rpc');
const dbg = require('./debug');

/** Where a build shipped inside the extension would live: bin/<platform>-<arch>/atari800 */
function bundledBinary(root) {
  return path.join(root, 'bin', `${process.platform}-${process.arch}`, 'atari800');
}

/**
 * Find the control-socket-capable emulator: the user's setting, then a build
 * bundled with the extension. Returns null when neither exists, so the caller
 * can explain how to get one (a stock atari800 has no control socket).
 */
function resolveBinary(configured, root) {
  const candidates = [];
  if (configured && configured.trim()) candidates.push(configured.trim().replace(/^~(?=\/)/, os.homedir()));
  if (root) candidates.push(bundledBinary(root));
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch (e) { /* try next */ }
  }
  return null;
}

/** A short socket path unique to a workspace (UNIX paths are limited to ~100 chars). */
function socketFor(workspaceKey) {
  const h = crypto.createHash('md5').update(String(workspaceKey || 'default')).digest('hex').slice(0, 10);
  return path.join(os.tmpdir(), `ataricode800-${h}.sock`);
}

class Emulator extends EventEmitter {
  /**
   * @param {{binary:string, socketPath:string}} opts
   */
  constructor(opts) {
    super();
    this.binary = opts.binary;
    this.socketPath = opts.socketPath;
    this.proc = null;
    this.rpc = null;
    this.options = null;
    this.starting = null;
  }

  get running() { return !!this.proc && this.proc.exitCode === null && !!this.rpc && !this.rpc.closed; }

  /**
   * (Re)start the emulator.
   * @param {{model?:string, basic?:boolean, turbo?:boolean, program?:string, extraArgs?:string[]}} o
   *   model is an atari800 flag such as -atari, -xl, -xe, -5200.
   */
  async start(o = {}) {
    if (this.starting) return this.starting;       // duplicate-launch guard
    this.starting = this._start(o).finally(() => { this.starting = null; });
    return this.starting;
  }

  async _start(o) {
    await this.stop();
    try { fs.unlinkSync(this.socketPath); } catch (e) { /* none */ }
    const args = [];
    if (o.model) args.push(o.model);
    args.push(o.basic ? '-basic' : '-nobasic');
    if (o.turbo) args.push('-turbo');
    args.push(...(o.extraArgs || []));
    args.push('-rpc', this.socketPath);
    if (o.program) args.push(/\.car$/i.test(o.program) ? '-cart' : '-run', o.program);   // cartridges are inserted, not run

    const env = Object.assign({}, process.env, { SDL_VIDEODRIVER: 'dummy', SDL_AUDIODRIVER: 'dummy' });
    const proc = cp.spawn(this.binary, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    this.proc = proc;
    this.options = Object.assign({}, o);
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    proc.on('exit', (code, sig) => {
      if (this.proc === proc) {
        this.proc = null;
        if (this.rpc) this.rpc.close();
        this.emit('exit', { code, signal: sig, stderr });
      }
    });
    const spawnFailed = new Promise((_, reject) => proc.once('error', reject));

    const rpc = new RpcClient(this.socketPath);
    try {
      await Promise.race([
        rpc.connectWithRetry(15000, () => proc.exitCode !== null),
        spawnFailed,
      ]);
    } catch (e) {
      await this.stop();
      throw new Error(e.code === 'ENOENT' ? `emulator not found: ${this.binary}` : (e.message + (stderr ? `\n${stderr}` : '')));
    }
    this.rpc = rpc;
    this.emit('started', this.options);
  }

  async stop() {
    const proc = this.proc;
    this.proc = null;
    if (this.rpc) {
      try { await Promise.race([this.rpc.request('quit'), new Promise((r) => setTimeout(r, 1500))]); } catch (e) { /* gone */ }
      this.rpc.close();
      this.rpc = null;
    }
    if (proc && proc.exitCode === null) {
      // `quit` makes it exit by itself; only force-kill if that did not happen
      // (the emulator ignores SIGTERM, so SIGKILL is the fallback).
      await new Promise((resolve) => {
        const t = setTimeout(() => proc.kill('SIGKILL'), 1500);
        proc.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
    try { fs.unlinkSync(this.socketPath); } catch (e) { /* none */ }
  }

  // ---- thin command wrappers -------------------------------------------
  _ok(line) {
    if (!this.running) return Promise.reject(new Error('emulator is not running'));
    return this.rpc.ok(line);
  }
  pause() { return this._ok('pause'); }
  run(frames) { return this._ok(frames ? `run ${frames.toString(16)}` : 'run'); }
  step(n = 1) { return this._ok(`step ${n.toString(16)}`); }
  reset(kind = 'cold') { return this._ok(`reset ${kind}`); }
  type(text) { return this._ok('type ' + text.replace(/\r?\n/g, '\\n')); }
  key(hex, frames = 4) { return this._ok(`key ${hex} ${frames.toString(16)}`); }
  joy(port, dir, fire) { return this._ok(`joy ${port} ${dir} ${fire ? 1 : 0}`); }
  consol(keys) { return this._ok('consol ' + (keys && keys.length ? keys.join(' ') : 'none')); }
  load(file) { return this._ok('load ' + file); }
  async state() { return dbg.parseState((await this._ok('state')).toString('latin1')); }
  async disasm(addr, count = 12) {
    const t = (await this._ok(`disasm ${addr.toString(16)} ${count.toString(16)}`)).toString('latin1');
    return dbg.parseDisasm(t);
  }
  dump(addr, len) { return this._ok(`dump ${addr.toString(16)} ${len.toString(16)}`); }
  poke(addr, bytes) {
    return this._ok(`poke ${addr.toString(16)} ${bytes.map((b) => b.toString(16).padStart(2, '0')).join(' ')}`);
  }
  setReg(name, value) { return this._ok(`setreg ${name} ${value.toString(16)}`); }
  /** Write a Buffer into emulated memory, a few bytes at a time (one command line each). */
  async inject(addr, buf, chunk = 32) {
    for (let i = 0; i < buf.length; i += chunk) {
      await this.poke(addr + i, [...buf.subarray(i, Math.min(buf.length, i + chunk))]);
    }
  }

  /** The 40x24 text screen as a string (OS screen codes -> ASCII), 24 lines. Text modes only. */
  async screenText() {
    const lo = parseInt(await this.peek(0x58, 1), 16);
    const hi = parseInt(await this.peek(0x59, 1), 16);
    const bytes = (await this.peek(lo | (hi << 8), 0x3c0)).split(' ').map((h) => parseInt(h, 16));
    const chars = bytes.map((c) => { c &= 0x7f; return String.fromCharCode(c < 0x40 ? c + 0x20 : c < 0x60 ? c - 0x40 : c); });
    const lines = [];
    for (let i = 0; i < 24; i++) lines.push(chars.slice(i * 40, i * 40 + 40).join('').replace(/\s+$/, ''));
    return lines.join('\n');
  }

  /** Wait until BASIC shows its READY prompt (the OS clears memory while it starts, so poke only after). */
  async waitForReady(timeoutMs = 20000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      if (/^\s*READY/m.test(await this.screenText())) return;
      if (Date.now() > end) throw new Error('BASIC did not reach READY');
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  async breakpoints() { return dbg.parseBreakpoints((await this._ok('bp')).toString('latin1')); }
  bpAdd(addr) { return this._ok(`bp ${addr.toString(16)}`); }
  bpRemove(addr) { return this._ok(`bp ${addr.toString(16)} clear`); }
  bpClear() { return this._ok('bp clear'); }

  /** Wait until the machine has stopped (a step/run-N finishes asynchronously). */
  async waitPaused(timeoutMs = 3000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const st = await this.state();
      if (st.paused) return st;
      if (Date.now() > end) throw new Error('emulator did not stop');
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  peek(addr, len = 1) { return this._ok(`peek ${addr.toString(16)} ${len.toString(16)}`).then((b) => b.toString('latin1')); }

  async regs() {
    const t = (await this._ok('regs')).toString('latin1');
    const o = {};
    for (const p of t.split(/\s+/)) {
      const m = /^(PC|A|X|Y|S|P)=([0-9a-f]+)$/i.exec(p);
      if (m) o[m[1]] = m[2].toUpperCase();
    }
    o.flags = t.split(/\s+/)[6] || '';
    return o;
  }

  /** Current frame: { width, height, pixels:Buffer (palette indexes) }. */
  async screen() {
    if (!this.running) throw new Error('emulator is not running');
    const r = await this.rpc.request('screen');
    if (!r.ok) throw new Error('screen: ' + r.body.toString('latin1'));
    const [, w, h] = r.status.split(' ');
    return { width: +w, height: +h, pixels: r.body };
  }

  /** 256 RGB triples as a Buffer of 768 bytes. */
  palette() { return this._ok('palette'); }
}

module.exports = { Emulator, resolveBinary, socketFor, bundledBinary };
