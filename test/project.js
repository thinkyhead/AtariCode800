/**
 * Tests for the project generator (no VSCode needed).
 *
 * Builds every language/target combination with the real cc65 tools and make,
 * checks the file headers, and (when an RPC-enabled atari800 is present) boots
 * each result and reads HELLO off the emulated screen.
 *
 * Run:  node test/project.js     (ATARI800_RPC_BIN overrides the emulator)
 */
'use strict';

const Module = require('module');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
// stub `vscode` so asm.js (project lookup) can be loaded
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return { workspace: { getConfiguration: () => ({ get: (k, d) => d }) }, window: {} };
  return origLoad.apply(this, [request, parent, isMain]);
};
const asm = require('../src/asm');
const { generate, validateName, parseOutput, TARGETS } = require('../src/project');
const { Emulator, resolveBinary, socketFor } = require('../src/emulator');

let failures = 0;
const check = (label, ok, detail) => {
  console.log((ok ? '  OK   ' : '  FAIL ') + label + (detail ? '  ' + detail : ''));
  if (!ok) failures++;
};
const skip = (label, why) => console.log('  SKIP ' + label + (why ? '  (' + why + ')' : ''));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const have = (tool) => cp.spawnSync('which', [tool]).status === 0;

function stockCfgs() {
  for (const d of ['/opt/local/share/cc65/cfg', '/opt/homebrew/share/cc65/cfg', '/usr/local/share/cc65/cfg']) {
    if (fs.existsSync(path.join(d, 'atari.cfg'))) {
      return { xex: fs.readFileSync(path.join(d, 'atari.cfg'), 'utf8'), cart: fs.readFileSync(path.join(d, 'atari-cart.cfg'), 'utf8') };
    }
  }
  return null;
}

function write(dir, files) {
  for (const f of files) {
    const p = path.join(dir, f.path);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, f.content);
  }
}

/** Text on the emulated screen (OS screen codes -> ASCII), from SAVMSC. */
async function screenText(emu) {
  const savmsc = parseInt(await emu.peek(0x58, 1), 16) | (parseInt(await emu.peek(0x59, 1), 16) << 8);
  const bytes = (await emu.peek(savmsc, 0x3c0)).split(' ').map((h) => parseInt(h, 16));
  return bytes.map((c) => { c &= 0x7f; return String.fromCharCode(c < 0x40 ? c + 0x20 : c < 0x60 ? c - 0x40 : c); }).join('');
}

console.log('names and markers');
check('valid name', validateName('hello', 'xex') === null);
check('digit first rejected', validateName('1abc', 'xex') !== null);
check('spaces rejected', validateName('a b', 'xex') !== null);
check('COM names limited to 8', validateName('ninechars', 'com') !== null && validateName('ninechars', 'xex') === null);
{
  const g = generate({ name: 'demo', lang: 'asm', target: 'xex' });
  const mk = g.files.find((f) => f.path === 'Makefile').content;
  check('Makefile declares its output', parseOutput(mk) === 'build/demo.xex' && g.output === 'build/demo.xex');
  check('foreign Makefile is not ours', parseOutput('all:\n\ttrue\n') === null);
  check('cart project ships mkcar.py', generate({ name: 'c', lang: 'asm', target: 'cart' }).files.some((f) => f.path === 'tools/mkcar.py'));
  check('xex project has no mkcar.py', !g.files.some((f) => f.path === 'tools/mkcar.py'));
}

function lookupTests() {
  console.log('project lookup');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac800-find-'));
  try {
    const g = generate({ name: 'demo', lang: 'asm', target: 'cart' });
    write(path.join(root, 'demo'), g.files);
    const found = asm.findProject(path.join(root, 'demo', 'src', 'main.s'));
    check('file in src/ finds its project', !!found && found.root === path.join(root, 'demo') && found.output === path.join(root, 'demo', 'build', 'demo.car'));
    fs.mkdirSync(path.join(root, 'plain'));
    fs.writeFileSync(path.join(root, 'plain', 'Makefile'), 'all:\n\ttrue\n');
    fs.writeFileSync(path.join(root, 'plain', 'x.s'), '');
    check('someone else\'s Makefile is not ours', asm.findProject(path.join(root, 'plain', 'x.s')) === null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
lookupTests();

// drive the real command with scripted answers: the language the user picks must be the one generated
async function commandTests() {
  console.log('new project command');
  const vscodeStub = (root, answers) => ({
    workspace: { getConfiguration: () => ({ get: (k, d) => d }), workspaceFolders: [] },
    window: {
      showQuickPick: async (items) => { const re = answers.shift(); return items.find((i) => re.test(i.label)); },
      showInputBox: async () => 'demo',
      showOpenDialog: async () => [{ fsPath: root }],
      showErrorMessage: (m) => console.log('    ERR', m), showWarningMessage: (m) => console.log('    WARN', m),
      showInformationMessage: async () => undefined,
      showTextDocument: async () => {},
    },
    commands: { executeCommand: async () => {} }, Uri: { file: (p) => ({ fsPath: p }) },
  });
  for (const [langRe, targetRe, mainFile, other] of [[/^Assembly/, /^XEX/, 'main.s', 'main.c'], [/^C /, /^COM/, 'main.c', 'main.s']]) {      // [language, kind, ...]
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac800-cmd-'));
    const saved = Module._load;
    Module._load = function (request, parent, isMain) {
      return request === 'vscode' ? vscodeStub(root, [targetRe, langRe]) : saved.apply(this, [request, parent, isMain]);
    };
    delete require.cache[require.resolve('../src/newproject')];
    try {
      await require('../src/newproject').newProject();
      const dir = path.join(root, 'demo');
      check(`${langRe}: writes ${mainFile}, not ${other}`, fs.existsSync(path.join(dir, 'src', mainFile)) && !fs.existsSync(path.join(dir, 'src', other)));
      const mk = fs.readFileSync(path.join(dir, 'Makefile'), 'utf8');
      check(`${langRe}: Makefile uses the matching tools`, langRe.source === '^Assembly' ? /LD65\)/.test(mk) && !/CL65\) -t/.test(mk) : /CL65\) -t/.test(mk));
    } finally { Module._load = saved; fs.rmSync(root, { recursive: true, force: true }); }
  }
  // a raw routine skips the language question (it is always assembly)
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac800-cmd-'));
    const saved = Module._load;
    let asked = 0;
    Module._load = function (request, parent, isMain) {
      if (request !== 'vscode') return saved.apply(this, [request, parent, isMain]);
      const stub = vscodeStub(root, [/^RAW/]);
      const pick = stub.window.showQuickPick;
      stub.window.showQuickPick = async (...a) => { asked++; return pick(...a); };
      return stub;
    };
    delete require.cache[require.resolve('../src/newproject')];
    try {
      await require('../src/newproject').newProject();
      const dir = path.join(root, 'demo');
      check('RAW: only the kind is asked, no language', asked === 1);
      check('RAW: writes a relocatable-routine project', fs.existsSync(path.join(dir, 'src', 'main.s')) && fs.existsSync(path.join(dir, 'tools', 'bin2data.py')) && fs.existsSync(path.join(dir, 'demo.cfg')));
    } finally { Module._load = saved; fs.rmSync(root, { recursive: true, force: true }); }
  }
}

async function main() {
  await commandTests();
  if (!['ca65', 'ld65', 'cl65', 'make', 'python3'].every(have)) { skip('build tests', 'cc65, make or python3 missing'); return; }
  const stock = stockCfgs();
  const bin = process.env.ATARI800_RPC_BIN
    || path.join(process.env.HOME, 'Projects', 'Retro', 'Atari800-RPC', 'src', 'atari800');
  const liveOk = !!resolveBinary(bin, null);
  let emu = null;
  let serial = 0;
  const fresh = () => new Emulator({ binary: bin, socketPath: socketFor('proj-' + process.pid + '-' + (serial++)) });
  if (!liveOk) skip('boot tests', 'no RPC-enabled atari800 at ' + bin);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac800-proj-'));

  try {
    for (const lang of ['asm', 'c']) {
      for (const target of Object.keys(TARGETS).filter((x) => x !== 'raw')) {      // raw routines: test/bindata.js
        const label = `${lang}/${target}`;
        if (process.env.ONLY && process.env.ONLY !== label) continue;
        const name = `hello${lang === 'c' ? 'c' : 'a'}`;
        console.log(label);
        const g = generate({ name, lang, target, stock: stock || undefined });
        const dir = path.join(root, label.replace('/', '-'));
        write(dir, g.files);
        const mk = cp.spawnSync('make', ['check'], { cwd: dir, encoding: 'utf8' });
        check(`${label}: make check`, mk.status === 0, mk.status === 0 ? mk.stdout.trim().split('\n').pop() : (mk.stderr || mk.stdout).slice(-300));
        const outFile = path.join(dir, g.output);
        check(`${label}: output exists`, fs.existsSync(outFile));
        if (!fs.existsSync(outFile)) continue;
        const b = fs.readFileSync(outFile);
        if (target === 'cart') {
          check(`${label}: CAR header, 8K type 1, size`, b.slice(0, 4).toString() === 'CART' && b.readUInt32BE(4) === 1 && b.length === 16 + 8192, `size ${b.length}`);
          const rom = b.slice(16);
          check(`${label}: cartridge header at $BFFA`, rom.readUInt16LE(0x1ffa) >= 0xa000 && rom.readUInt16LE(0x1ffa) < 0xbffa && rom[0x1ffc] === 0, `run=${rom.readUInt16LE(0x1ffa).toString(16)}`);
        } else {
          check(`${label}: starts FF FF, has RUNAD chunk`, b[0] === 0xff && b[1] === 0xff && b.includes(Buffer.from([0xe0, 0x02, 0xe1, 0x02])), `size ${b.length}`);
        }
        // a second make is a no-op (dependencies are right)
        const again = cp.spawnSync('make', [], { cwd: dir, encoding: 'utf8' });
        check(`${label}: rebuild is up to date`, /up to date|Nothing to be done/i.test(again.stdout + again.stderr), (again.stdout + again.stderr).trim().slice(0, 80));
        // clean
        const cl = cp.spawnSync('make', ['clean'], { cwd: dir });
        check(`${label}: make clean`, cl.status === 0 && !fs.existsSync(path.join(dir, 'build')));
        cp.spawnSync('make', [], { cwd: dir });

        if (!liveOk) continue;
        emu = fresh();
        // cartridges go through the same start-with-program path the panel uses; others are loaded afterwards
        await emu.start({ model: '-atari', basic: false, turbo: true, program: target === 'cart' ? outFile : undefined });
        await sleep(600);
        // A COM program returns to DOS; with no DOS in the emulator the machine then shows BOOT ERROR and
        // wipes the screen, so stop where it returns (`done` in assembly, `_exit` in C) and look then.
        let stopAt = null;
        if (target === 'com') {
          const lbl = fs.readFileSync(path.join(dir, 'build', `${name}.lbl`), 'utf8');
          stopAt = parseInt(new RegExp('^al ([0-9A-F]+) \\.' + (lang === 'asm' ? 'done' : '_exit') + '$', 'm').exec(lbl)[1], 16);
          await emu.bpAdd(stopAt);
        }
        if (target !== 'cart') await emu.load(outFile);
        await emu.run();
        // the picture: 96 rows x 40 bytes at $4000, four pixel values, mirror-symmetric top to bottom
        let pic = null;
        for (let i = 0; i < 80 && !pic; i++) {
          await sleep(100);
          if (stopAt !== null && !(await emu.state()).paused) continue;
          const b = await emu.dump(0x4000, 3840);
          if (b[0] !== 0 || b[1] !== 0) pic = b;       // the corner pixels are never all background
        }
        const values = new Set();
        if (pic) for (const byte of pic) for (let s = 0; s < 8; s += 2) values.add((byte >> s) & 3);
        check(`${label}: draws a 4-color picture at $4000`, !!pic && values.size === 4, pic ? `values ${[...values]}` : 'nothing drawn');
        if (pic) {
          check(`${label}: picture is symmetric top to bottom`, Buffer.compare(pic.subarray(0, 40), pic.subarray(95 * 40, 96 * 40)) === 0
            && Buffer.compare(pic.subarray(10 * 40, 11 * 40), pic.subarray(85 * 40, 86 * 40)) === 0);
        }
        if (stopAt !== null) {
          check(`${label}: stops where it returns to DOS`, (await emu.regs()).PC === stopAt.toString(16).toUpperCase().padStart(4, '0'));
          const dl = parseInt(await emu.peek(0x230, 1), 16) | (parseInt(await emu.peek(0x231, 1), 16) << 8);
          check(`${label}: gives the OS display list back`, dl !== 0x3f00, `SDLST=${dl.toString(16)}`);
        } else {
          const dl = parseInt(await emu.peek(0x230, 1), 16) | (parseInt(await emu.peek(0x231, 1), 16) << 8);
          check(`${label}: ANTIC is pointed at our display list`, dl === 0x3f00, `SDLST=${dl.toString(16)}`);
          const seen = new Set();
          for (let i = 0; i < 12; i++) { seen.add(await emu.peek(0x2c8, 1)); await sleep(60); }
          check(`${label}: colors are cycling`, seen.size > 1, `COLOR4 values ${[...seen]}`);
          if (lang === 'asm') {
            // the pace: 120 video frames (2 s on NTSC) must advance the color step by 120 / STEP_FRAMES = 20
            const lbl = fs.readFileSync(path.join(dir, 'build', `${name}.lbl`), 'utf8');
            const stepAddr = parseInt(/^al ([0-9A-F]+) \.frame$/m.exec(lbl)[1], 16);
            await emu.pause(); await sleep(100);
            const f1 = parseInt(await emu.peek(stepAddr, 1), 16);
            await emu.run(120); await emu.waitPaused(10000);
            const f2 = parseInt(await emu.peek(stepAddr, 1), 16);
            const steps = (f2 - f1 + 256) & 255;
            check(`${label}: color steps run at 10 a second (20 steps in 120 frames)`, steps >= 19 && steps <= 21, `${steps} steps`);
          }
        }
        await emu.stop();
      }
    }
  } finally {
    if (emu) await emu.stop().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().then(() => {
  console.log(failures ? `${failures} FAILURE(S)` : 'all project checks passed');
  process.exit(failures ? 1 : 0);
}).catch((e) => { console.error(e); process.exit(1); });
