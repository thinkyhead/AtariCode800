/**
 * Tests for raw routines and binary-to-text conversion (no VSCode needed).
 *
 *   - scripts/bin2data.py: every format decodes back to the original bytes
 *   - a raw project builds, `make check` accepts relocatable code and rejects code that is not
 *   - each BASIC format runs in a real emulator and USR gives the right answer; a damaged
 *     listing is caught by its checksum
 *   - writing the routine straight into emulated memory (what Run in Emulator Screen does) works
 *
 * Run:  node test/bindata.js     (ATARI800_RPC_BIN overrides the emulator)
 */
'use strict';

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generate, parseLoad } = require('../src/project');
const { Emulator, resolveBinary, socketFor } = require('../src/emulator');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'bin2data.py');
let failures = 0;
const check = (label, ok, detail) => {
  console.log((ok ? '  OK   ' : '  FAIL ') + label + (detail ? '  ' + detail : ''));
  if (!ok) failures++;
};
const skip = (label, why) => console.log('  SKIP ' + label + (why ? '  (' + why + ')' : ''));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const have = (tool) => cp.spawnSync('which', [tool]).status === 0;

function convert(fmt, file, extra = []) {
  const r = cp.spawnSync('python3', ['-B', SCRIPT, fmt, file, ...extra], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** The inverse of the string-literal mapping: private-use characters are bytes, the rest are themselves. */
function fromLiteral(s) {
  return Buffer.from([...s].map((ch) => {
    const o = ch.codePointAt(0);
    return o >= 0xe000 && o <= 0xe0ff ? ((o >= 0xe080 ? 0x80 : 0) | (o & 0x7f)) : o;
  }));
}

function decodeUsr(text) {
  const lits = [];
  for (const line of text.split('\n')) {
    const m = /^\d+ [^"]*"(.*)"$/.exec(line);
    if (m) lits.push(m[1]);
  }
  return fromLiteral(lits.join(''));
}
function decodeData(text) {
  const nums = [];
  let sum = null;
  const lines = text.split('\n').filter((l) => /^\d+ DATA /.test(l));
  lines.forEach((l, i) => {
    const v = l.replace(/^\d+ DATA /, '').split(',').map(Number);
    if (i === lines.length - 1) sum = v[0]; else nums.push(...v);
  });
  return { bytes: Buffer.from(nums), sum };
}
function decodeHex(text) {
  const bytes = [];
  let linesOk = true;
  for (const l of text.split('\n')) {
    const m = /^\d+ DATA ([0-9A-F]+),(\d+)$/.exec(l);
    if (!m) continue;
    const row = m[1].match(/../g).map((h) => parseInt(h, 16));
    if (row.reduce((a, b) => a + b, 0) !== Number(m[2])) linesOk = false;
    bytes.push(...row);
  }
  return { bytes: Buffer.from(bytes), linesOk };
}

function formatTests(dir) {
  console.log('bin2data formats');
  const mk = (name, bytes) => { const p = path.join(dir, name); fs.writeFileSync(p, Buffer.from(bytes)); return p; };
  const all = Array.from({ length: 256 }, (_, i) => i).filter((b) => b !== 0x22 && b !== 0x9b);   // every embeddable byte
  const sample = mk('all.bin', all);

  check('usr: every embeddable byte value survives the string literal', decodeUsr(convert('usr', sample).out).equals(Buffer.from(all)));
  const usrOut = convert('usr', sample).out;
  check('usr: long code is split into lines that fit BASIC (120 characters)',
    usrOut.split('\n').every((l) => [...l].length <= 120) && /DIM C\$\(254\)/.test(usrOut), `${usrOut.split('\n').length} lines`);

  const d = decodeData(convert('data', sample).out);
  check('data: bytes and checksum', d.bytes.equals(Buffer.from(all)) && d.sum === all.reduce((a, b) => a + b, 0));
  const h = decodeHex(convert('hex', sample).out);
  check('hex: bytes and every line checksum', h.bytes.equals(Buffer.from(all)) && h.linesOk);
  const c = convert('carray', sample).out;
  check('carray: bytes', Buffer.from((c.match(/0x[0-9A-F]{2}/g) || []).map((x) => parseInt(x, 16))).equals(Buffer.from(all))
    && /#define ALL_SIZE 254/.test(c));
  check('data: --addr and --line are honoured',
    /^50 FOR I=0 TO 253:READ B:S=S\+B:POKE 49152\+I,B:NEXT I$/m.test(convert('data', sample, ['--addr', '$C000', '--line', '50']).out));
  check('every output line fits BASIC (data)', convert('data', sample).out.split('\n').every((l) => l.length <= 120));
  check('every output line fits BASIC (hex)', convert('hex', sample).out.split('\n').every((l) => l.length <= 120));

  const bad = convert('usr', mk('bad.bin', [0x68, 0x22, 0x60, 0x9b]));
  check('usr: refuses bytes that cannot be in a string, and says where',
    bad.code === 1 && /offset 1 \(\$22/.test(bad.err) && /offset 3 \(\$9B/.test(bad.err), bad.err.trim().slice(0, 100));
  check('data still works for those bytes', decodeData(convert('data', path.join(dir, 'bad.bin')).out).bytes.equals(Buffer.from([0x68, 0x22, 0x60, 0x9b])));
  check('empty file is an error', convert('usr', mk('empty.bin', [])).code === 1);
  check('unknown format prints usage', cp.spawnSync('python3', ['-B', SCRIPT, 'nope', sample], { encoding: 'utf8' }).status === 2);
}

function rawProject(dir) {
  console.log('raw project');
  const g = generate({ name: 'half', lang: 'asm', target: 'raw' });
  const proj = path.join(dir, 'half');
  for (const f of g.files) {
    const p = path.join(proj, f.path);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, f.content);
  }
  const make = (...a) => cp.spawnSync('make', a, { cwd: proj, encoding: 'utf8' });
  const mk = fs.readFileSync(path.join(proj, 'Makefile'), 'utf8');
  check('Makefile declares the load address', parseLoad(mk) === 0x600);
  check('only raw projects declare one', parseLoad(fs.readFileSync(path.join(proj, 'Makefile'), 'utf8').replace('target raw', 'x').replace('# ataricode800-load: 0600', '')) === null);
  const b = make();
  check('make builds build/half.bin', b.status === 0 && fs.existsSync(path.join(proj, 'build', 'half.bin')), b.stderr.slice(-200));
  const bin = fs.readFileSync(path.join(proj, 'build', 'half.bin'));
  check('the file is raw code: no $FFFF header, starts with PLA', bin[0] === 0x68 && bin.length < 256, `${bin.length} bytes`);
  const ck = make('check');
  check('make check accepts relocatable code', ck.status === 0 && /relocatable/.test(ck.stdout), ck.stdout.trim());
  for (const t of ['usr', 'data', 'hex', 'carray']) {
    const r = make(t);
    check(`make ${t}`, r.status === 0, r.stderr.slice(-150));
  }
  check('make usr output matches the converter', fs.readFileSync(path.join(proj, 'build', 'half.usr.ulst'), 'utf8') === convert('usr', path.join(proj, 'build', 'half.bin'), ['--name', 'half']).out);

  // code that is not relocatable must be refused
  const src = path.join(proj, 'src', 'main.s');
  const orig = fs.readFileSync(src, 'utf8');
  fs.writeFileSync(src, orig.replace('        rts\n\n@bad:', '        jmp     start+20                ; absolute: breaks relocation\n\n@bad:'));
  make('clean');
  const bad = make('check');
  check('make check rejects code with an absolute reference to itself', bad.status !== 0 && /NOT relocatable/.test(bad.stdout + bad.stderr), (bad.stdout + bad.stderr).trim().slice(-120));
  fs.writeFileSync(src, orig);
  make('clean'); make();

  // a program whose routine does not fit the page
  const cfgPath = path.join(proj, 'half.cfg');
  const cfg = fs.readFileSync(cfgPath, 'utf8');
  fs.writeFileSync(cfgPath, cfg.replace('size = $0100', 'size = $0010'));
  const over = make('clean', 'all');
  check('a routine bigger than its area is a link error', over.status !== 0 && /overflow/i.test(over.stderr + over.stdout), (over.stderr + over.stdout).trim().slice(-100));
  fs.writeFileSync(cfgPath, cfg);
  make('clean'); make();
  return proj;
}

async function emulatorTests(proj, dir) {
  console.log('emulator');
  const bin = process.env.ATARI800_RPC_BIN || path.join(process.env.HOME, 'Projects', 'Retro', 'Atari800-RPC', 'src', 'atari800');
  if (!resolveBinary(bin, null)) { skip('emulator tests', 'no RPC-enabled atari800 at ' + bin); return; }
  const half = path.join(proj, 'build', 'half.bin');
  let serial = 0;

  const runBasic = async (ulstText, label, expect, extra) => {
    const ulst = path.join(dir, `${label}.ulst`);
    fs.writeFileSync(ulst, ulstText);
    const bas = path.join(dir, `${label.toUpperCase().slice(0, 8)}.BAS`);
    try { fs.unlinkSync(bas); } catch (e) { /* none */ }
    const tk = cp.spawnSync('python3', ['-B', path.join(ROOT, 'python', 'basic.py'), ulst, '-o', bas], { cwd: path.join(ROOT, 'python'), encoding: 'utf8' });
    if (!fs.existsSync(bas)) { check(`${label}: tokenizes`, false, (tk.stdout + tk.stderr).slice(-200)); return null; }
    const emu = new Emulator({ binary: bin, socketPath: socketFor(`bindata-${process.pid}-${serial++}`) });
    try {
      await emu.start({ model: '-atari', basic: true, turbo: true });
      await emu.waitForReady();
      await emu.load(bas);
      await emu.run();
      let text = '';
      for (let i = 0; i < 60; i++) {
        await sleep(100);
        text = await emu.screenText();
        if (expect.test(text)) break;
      }
      check(`${label}: ${extra}`, expect.test(text), JSON.stringify(text.split('\n').filter(Boolean).slice(0, 6)));
      return text;
    } finally { await emu.stop(); }
  };

  const U = 'PRINT USR';
  await runBasic(convert('usr', half, ['--line', '10']).out + `20 ${U}(HALF,21)\n`, 'usr', /^\s*42$/m, 'USR(21) = 42 from a string literal');
  await runBasic(convert('data', half).out + `300 ${U}(1536,21)\n`, 'data', /^\s*42$/m, 'USR(21) = 42 from DATA lines');
  await runBasic(convert('hex', half).out + `300 ${U}(1536,21)\n`, 'hex', /^\s*42$/m, 'USR(21) = 42 from hex lines');

  const data = convert('data', half).out;
  const broken = data.replace(/(\d+ DATA )104,201/, '$1104,202');
  await runBasic(broken + `300 ${U}(1536,21)\n`, 'dataBad', /CHECKSUM ERROR/, 'a wrong DATA value is reported');
  const hex = convert('hex', half).out;
  const brokenHex = hex.replace('DATA 68C901', 'DATA 68C801');
  await runBasic(brokenHex + `300 ${U}(1536,21)\n`, 'hexBad', /CHECKSUM ERROR IN DATA LINE 1/, 'a typo in a hex line names the line');

  // a long routine goes through the several-pieces path
  const long = path.join(dir, 'long.bin');
  const body = [0x68, 0xc9, 0x01, 0xd0, 0x7e, 0x68, 0x85, 0xd5, 0x68, 0x85, 0xd4, 0x06, 0xd4, 0x26, 0xd5, 0x60];
  // pad with NOPs after the first RTS: the extra bytes are never run, they only make the literal long
  fs.writeFileSync(long, Buffer.concat([Buffer.from(body), Buffer.alloc(150, 0xea)]));
  const usrLong = convert('usr', long, ['--line', '10']).out;
  check('the long USR listing uses several lines', /DIM C\$\(166\)/.test(usrLong) && (usrLong.match(/C\$\(LEN\(C\$\)\+1\)=/g) || []).length === 2);
  await runBasic(usrLong + `100 ${U}(LONG,21)\n`, 'usrLong', /^\s*42$/m, 'a 166-byte routine in a DIM string works');

  // what Run in Emulator Screen does: no file loading, bytes written into memory
  const emu = new Emulator({ binary: bin, socketPath: socketFor(`bindata-${process.pid}-${serial++}`) });
  try {
    await emu.start({ model: '-atari', basic: true, turbo: true });
    await emu.waitForReady();
    await emu.inject(0x600, fs.readFileSync(half));
    check('inject writes the routine at $0600', (await emu.dump(0x600, 3)).toString('hex') === '68c901');
    await emu.type('PRINT USR(1536,21)\\n');
    let text = '';
    for (let i = 0; i < 40 && !/^\s*42$/m.test(text); i++) { await sleep(150); text = await emu.screenText(); }
    check('PRINT USR(1536,21) after inject = 42', /^\s*42$/m.test(text), JSON.stringify(text.split('\n').filter(Boolean).slice(0, 5)));
  } finally { await emu.stop(); }
}

(async () => {
  if (!have('python3')) { skip('all', 'python3 missing'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac800-bin-'));
  try {
    formatTests(dir);
    if (['ca65', 'ld65', 'make'].every(have)) {
      const proj = rawProject(dir);
      await emulatorTests(proj, dir);
    } else skip('raw project', 'cc65 or make missing');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log(failures ? `${failures} FAILURE(S)` : 'all binary-data checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
