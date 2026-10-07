/**
 * AtariCode800 - Import an ATASCII .LST or tokenized .BAS as a new, unsaved
 * Unicode (.ULST) document.
 *
 * The conversion is python/import_ulst.py, shared with the Sublime package:
 * it detects the format from the file's content, so a .LST that is already
 * Unicode text is passed through and a .BAS is re-LISTed by basic.py.
 */

'use strict';

const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const basic = require('./basic');

function convert(context, file) {
  return new Promise((resolve, reject) => {
    const tool = basic.basicToolPath(context);
    if (!tool) {
      reject(new Error('Could not find the tokenizer. Set "ataricode800.basicToolPath".'));
      return;
    }
    const py = vscode.workspace.getConfiguration('ataricode800').get('pythonPath', 'python3');
    cp.execFile(py, ['-B', path.join(path.dirname(tool), 'import_ulst.py'), file],
      { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr.toString().trim() || err.message));
        } else {
          resolve(stdout.toString('utf8'));
        }
      });
  });
}

/** An untitled URI beside the source, named NAME.ULST (NAME-2.ULST, ... if
 *  that file exists) so Save suggests a sensible place and never clobbers. */
function untitledUri(file) {
  const dir = path.dirname(file);
  const base = path.basename(file).replace(/\.[^.]*$/, '');
  let name = `${base}.ULST`;
  for (let n = 2; fs.existsSync(path.join(dir, name)); n++) name = `${base}-${n}.ULST`;
  return vscode.Uri.file(path.join(dir, name)).with({ scheme: 'untitled' });
}

async function importUlst(context, uri) {
  let file = uri && uri.fsPath;
  if (!file) {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Import as ULST',
      filters: { 'Atari BASIC (LST, BAS)': ['lst', 'LST', 'bas', 'BAS'], 'All files': ['*'] },
    });
    if (!picked || !picked.length) return;
    file = picked[0].fsPath;
  }
  let text;
  try {
    text = await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: `AtariCode800: importing ${path.basename(file)}\u2026`,
    }, () => convert(context, file));
  } catch (e) {
    vscode.window.showErrorMessage(`AtariCode800 import failed: ${e.message}`);
    return;
  }
  const doc = await vscode.workspace.openTextDocument(untitledUri(file));
  const ed = await vscode.window.showTextDocument(doc);
  await ed.edit((b) => b.insert(new vscode.Position(0, 0), text));
  await vscode.languages.setTextDocumentLanguage(doc, 'ataribasic');
  ed.selection = new vscode.Selection(0, 0, 0, 0);
}

function register(context) {
  context.subscriptions.push(vscode.commands.registerCommand(
    'ataricode800.importUlst', (uri) => importUlst(context, uri)));
}

module.exports = { register };
