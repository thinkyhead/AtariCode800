/**
 * Client for the atari800 control socket (the `-rpc` build).
 *
 * Protocol: one ASCII request line; reply is `STATUS\nLEN\nBODY` where STATUS
 * is `ok [extra]` or `err`, and LEN is the body length in bytes. Requests are
 * answered in order, so this client keeps a FIFO of pending promises.
 *
 * Pure Node (no `vscode`), so it can be tested headlessly.
 */

'use strict';

const net = require('net');

const REQUEST_TIMEOUT_MS = 15000;

class RpcError extends Error {}

class RpcClient {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.pending = [];
    this.closed = true;
  }

  /** Connect once; rejects if the emulator is not listening yet. */
  connect() {
    return new Promise((resolve, reject) => {
      // 'tcp:HOST:PORT' (loopback; used on Windows, which has no usable UNIX
      // sockets for Node) or a UNIX socket path.
      const m = /^tcp:(?:([^:]+):)?(\d+)$/.exec(this.socketPath);
      const s = m
        ? net.createConnection({ host: m[1] || '127.0.0.1', port: Number(m[2]) })
        : net.createConnection(this.socketPath);
      const onErr = (e) => reject(e);
      s.once('error', onErr);
      s.once('connect', () => {
        s.removeListener('error', onErr);
        this.sock = s;
        this.closed = false;
        s.on('data', (d) => this._onData(d));
        s.on('error', (e) => this._fail(e));
        s.on('close', () => this._fail(new RpcError('emulator connection closed')));
        resolve(this);
      });
    });
  }

  /** Retry connect() until the emulator opens its socket. */
  async connectWithRetry(timeoutMs = 15000, shouldAbort = () => false) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (shouldAbort()) throw new RpcError('emulator exited before opening its control socket');
      try {
        await this.connect();
        await this.ok('ping');
        return this;
      } catch (e) {
        if (this.sock) { this.sock.destroy(); this.sock = null; }
        if (Date.now() > deadline) throw new RpcError('emulator did not open its control socket');
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  }

  close() {
    this.closed = true;
    if (this.sock) this.sock.destroy();
    this.sock = null;
    this._fail(new RpcError('closed'));
  }

  /** Send one command. Resolves { status, ok, body: Buffer }. */
  request(line) {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.sock) {
        reject(new RpcError('not connected'));
        return;
      }
      const entry = { resolve, reject, timer: null };
      entry.timer = setTimeout(() => {
        const i = this.pending.indexOf(entry);
        if (i >= 0) this.pending.splice(i, 1);
        reject(new RpcError(`timeout waiting for reply to "${line.split(' ')[0]}"`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.push(entry);
      this.sock.write(line + '\n');
    });
  }

  /** Like request(), but throws on `err` and returns the body Buffer. */
  async ok(line) {
    const r = await this.request(line);
    if (!r.ok) throw new RpcError(`${line.split(' ')[0]}: ${r.body.toString('latin1')}`);
    return r.body;
  }

  _onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const nl1 = this.buf.indexOf(10);
      if (nl1 < 0) return;
      const nl2 = this.buf.indexOf(10, nl1 + 1);
      if (nl2 < 0) return;
      const status = this.buf.toString('latin1', 0, nl1);
      const len = parseInt(this.buf.toString('latin1', nl1 + 1, nl2), 10);
      if (!(len >= 0)) { this._fail(new RpcError('protocol error: bad length')); return; }
      if (this.buf.length < nl2 + 1 + len) return;      // body not complete yet
      const body = this.buf.subarray(nl2 + 1, nl2 + 1 + len);
      this.buf = this.buf.subarray(nl2 + 1 + len);
      const entry = this.pending.shift();
      if (entry) {
        clearTimeout(entry.timer);
        entry.resolve({ status, ok: status.startsWith('ok'), body: Buffer.from(body) });
      }
    }
  }

  _fail(err) {
    this.closed = true;
    const p = this.pending;
    this.pending = [];
    for (const e of p) { clearTimeout(e.timer); e.reject(err); }
  }
}

module.exports = { RpcClient, RpcError };
