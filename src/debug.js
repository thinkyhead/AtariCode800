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

module.exports = { parseState, parseDisasm, parseBreakpoints, hexRows, parseAddr };
