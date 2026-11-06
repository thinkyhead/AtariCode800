/**
 * AtariCode800: Convert Binary to Data...
 *
 * Turns a binary (a built routine, a data file) into text for a program: a C array, a BASIC string
 * literal for USR(ADR(...)), DATA statements with a POKE loader, or hex DATA lines with a checksum
 * per line. The conversion itself is scripts/bin2data.py, the same script generated projects carry
 * in tools/, so `make usr` and this command give identical output.
 */

'use strict';

const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const asm = require('./asm');

const FORMATS = [
  { fmt: 'usr', label: 'BASIC string for USR', detail: 'ADR("...") with the bytes as a string literal. Code must be relocatable and free of " and EOL bytes.', lang: 'ataribasic' },
  { fmt: 'data', label: 'BASIC DATA and POKE loader', detail: 'Decimal DATA lines, a loader, and a checksum. Works for any bytes.', lang: 'ataribasic', needsAddr: true },
  { fmt: 'hex', label: 'BASIC hex type-in listing', detail: 'Hex DATA lines with a checksum per line, like a magazine listing.', lang: 'ataribasic', needsAddr: true },
  { fmt: 'carray', label: 'C array', detail: 'const unsigned char array and a size macro.', lang: 'c' },
];

function cfg(key, dflt) {
  return vscode.workspace.getConfiguration('ataricode800').get(key, dflt);
}

/** Run bin2data.py. Resolves with its stdout; rejects with its message. */
function convertFile(context, fmt, file, extra = []) {
  const script = path.join(context.extensionPath, 'scripts', 'bin2data.py');
  return new Promise((resolve, reject) => {
    cp.execFile(String(cfg('pythonPath', 'python3')), ['-B', script, fmt, file, ...extra], { maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || '').trim() || (err.code === 'ENOENT' ? 'python3 not found. Set ataricode800.pythonPath.' : err.message)));
      resolve(stdout);
    });
  });
}

async function convertBinary(context, uri) {
  let file = uri && uri.fsPath;
  if (!file) {
    const ed = vscode.window.activeTextEditor;
    const proj = ed ? asm.findProject(ed.document.fileName) : null;
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false, openLabel: 'Convert', title: 'Choose the binary to convert',
      defaultUri: proj && fs.existsSync(proj.output) ? vscode.Uri.file(proj.output) : undefined,
    });
    if (!picked || !picked.length) return;
    file = picked[0].fsPath;
  }
  const pick = await vscode.window.showQuickPick(FORMATS.map((f) => ({ ...f })), { title: 'Convert Binary to Data: format', placeHolder: path.basename(file) });
  if (!pick) return;
  const extra = [];
  if (pick.needsAddr) {
    const addr = await vscode.window.showInputBox({
      title: 'Address to POKE the bytes at', value: '1536', prompt: 'Decimal, or $HEX. 1536 ($0600) is the start of page 6.',
      validateInput: (v) => (/^(\$[0-9a-f]{1,4}|0x[0-9a-f]{1,4}|\d{1,5})$/i.test(v.trim()) ? undefined : 'A number from 0 to 65535, or $HEX'),
    });
    if (!addr) return;
    extra.push('--addr', addr.trim());
  }
  let text;
  try {
    text = await convertFile(context, pick.fmt, file, extra);
  } catch (e) {
    vscode.window.showErrorMessage(`AtariCode800: ${e.message}`);
    return;
  }
  const doc = await vscode.workspace.openTextDocument({ content: text, language: pick.lang });
  await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: false });
}

module.exports = { convertBinary, convertFile, FORMATS };
