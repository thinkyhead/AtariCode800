/**
 * Parsing and formatting for the Debug pane.
 *
 * Turns the emulator's text replies (`state`, `disasm`, `bp`, memory dumps)
 * into plain data for the panel. Pure (no `vscode`), so it can be tested
 * headlessly against real emulator output.
 */

'use strict';

/** "paused reason=breakpoint frame=812" -> { paused, reason, frame } */
function parseState(text) {
  const t = String(text).trim().split(/\s+/);
  const o = { paused: t[0] === 'paused', reason: 'none', frame: 0 };
  for (const p of t.slice(1)) {
    const m = /^(reason|frame)=(\S+)$/.exec(p);
    if (m) o[m[1]] = m[1] === 'frame' ? parseInt(m[2], 10) : m[2];
  }
  return o;
}

/**
 * Lines like "2002: 8D 00 06  STA $0600" -> [{ addr:'2002', bytes:'8D 00 06', text:'STA $0600' }]
 * (the bytes column is fixed width; the mnemonic always starts with a letter that is not
 * followed by a space, so it is never mistaken for a hex byte).
 */
function parseDisasm(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = /^([0-9A-F]{4}): ((?:[0-9A-F]{2} )+) *(.*)$/.exec(line);
    if (m) out.push({ addr: m[1], bytes: m[2].trim(), text: m[3].trim() });
  }
  return out;
}

/** "2 breakpoints: 2000 2005" / "no breakpoints" -> ['2000','2005'] */
function parseBreakpoints(text) {
  const m = /:\s*([0-9A-Fa-f ]+)$/.exec(String(text).trim());
  return m ? m[1].trim().split(/\s+/).map((s) => s.toUpperCase().padStart(4, '0')) : [];
}

/** Hex rows for a memory view. */
function hexRows(buf, start, perRow = 16) {
  const rows = [];
  for (let i = 0; i < buf.length; i += perRow) {
    const chunk = buf.subarray(i, i + perRow);
    const bytes = [...chunk].map((b) => b.toString(16).toUpperCase().padStart(2, '0'));
    // Atari characters 32..125 mostly line up with ASCII; show the rest as dots.
    const ascii = [...chunk].map((b) => { const c = b & 0x7f; return c >= 32 && c < 127 ? String.fromCharCode(c) : '.'; }).join('');
    rows.push({ addr: ((start + i) & 0xffff).toString(16).toUpperCase().padStart(4, '0'), bytes, ascii });
  }
  return rows;
}

/** "$0600" / "0x600" / "600" -> 1536; invalid -> null. Hex is the default radix. */
function parseAddr(s) {
  const t = String(s).trim().replace(/^\$|^0x/i, '');
  if (!/^[0-9a-f]{1,4}$/i.test(t)) return null;
  return parseInt(t, 16);
}

/** One or more hex bytes ("A9", "a9 05", "$A9,$05") -> [0xA9, ...]; null if any is not 1-2 hex digits. */
function parseBytes(s) {
  const parts = String(s).trim().split(/[\s,]+/).map((t) => t.replace(/^\$|^0x/i, '')).filter(Boolean);
  if (!parts.length || parts.length > 64) return null;
  const out = [];
  for (const t of parts) {
    if (!/^[0-9a-f]{1,2}$/i.test(t)) return null;
    out.push(parseInt(t, 16));
  }
  return out;
}

const REGS = { PC: 4, A: 2, X: 2, Y: 2, S: 2, P: 2 };

/** Validate a register edit: returns the value as a number, or null. PC takes 4 hex digits, the rest 2. */
function parseRegValue(reg, s) {
  const width = REGS[String(reg).toUpperCase()];
  if (!width) return null;
  const t = String(s).trim().replace(/^\$|^0x/i, '');
  return new RegExp('^[0-9a-f]{1,' + width + '}$', 'i').test(t) ? parseInt(t, 16) : null;
}

/** Toggle one flag in P by display index (0 = N ... 7 = C). Bit 5 (unused) is kept set, as the 6502 pushes it. */
function toggleFlag(p, index) {
  return ((p ^ (0x80 >> index)) | 0x20) & 0xff;
}

module.exports = { parseState, parseDisasm, parseBreakpoints, hexRows, parseAddr, parseBytes, parseRegValue, toggleFlag, REGS };
