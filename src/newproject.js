/**
 * AtariCode800: New Atari Project...
 *
 * Asks for language, target and name, then writes the linker config, Makefile and
 * a hello-world source (see project.js) into a new folder. Build and Run then use
 * the Makefile for any file inside the project (see asm.findProject).
 */

'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const project = require('./project');
const asm = require('./asm');

function cfg(key, dflt) {
  return vscode.workspace.getConfiguration('ataricode800').get(key, dflt);
}

/** cc65's atari.cfg and atari-cart.cfg, copied into C projects so the memory map is theirs to edit. */
function readStockConfigs() {
  const dirs = [String(cfg('cc65CfgDir', '')).trim(), '/opt/local/share/cc65/cfg', '/opt/homebrew/share/cc65/cfg', '/usr/local/share/cc65/cfg'].filter(Boolean);
  for (const d of dirs) {
    try {
      return {
        xex: fs.readFileSync(path.join(d, 'atari.cfg'), 'utf8'),
        cart: fs.readFileSync(path.join(d, 'atari-cart.cfg'), 'utf8'),
      };
    } catch (e) { /* try the next */ }
  }
  return null;
}

/** Exposed for tests: the prompts, with the picks made by whoever calls. */
async function newProject() {
  const targetPick = await vscode.window.showQuickPick(
    Object.entries(project.TARGETS).map(([target, t]) => ({ target, label: t.label, detail: t.detail })),
    { title: 'New Atari Project (1/3): kind of binary', placeHolder: 'What should it build?' });
  if (!targetPick) return;

  // A raw routine has to be relocatable, so it is assembly; the others can be assembly or C.
  let langPick = { lang: 'asm', label: project.LANGS.asm.label };
  if (targetPick.target !== 'raw') {
    langPick = await vscode.window.showQuickPick(
      Object.entries(project.LANGS).map(([lang, l]) => ({ lang, label: l.label })),
      { title: 'New Atari Project (2/3): language', placeHolder: 'What will you write it in?' });
    if (!langPick) return;
  }

  const name = await vscode.window.showInputBox({
    title: 'New Atari Project (3/3): name',
    prompt: 'Project and file name',
    validateInput: (v) => project.validateName(v, targetPick.target) || undefined,
  });
  if (!name) return;

  const here = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  const picked = await vscode.window.showOpenDialog({
    canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
    openLabel: 'Create project here', title: 'Choose the folder to create the project in',
    defaultUri: here ? here.uri : undefined,
  });
  if (!picked || !picked.length) return;
  const dir = path.join(picked[0].fsPath, name);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) {
    vscode.window.showErrorMessage(`AtariCode800: ${dir} already exists and is not empty.`);
    return;
  }

  let gen;
  try {
    gen = project.generate({ name, lang: langPick.lang, target: targetPick.target, stock: readStockConfigs() || undefined });
  } catch (e) {
    vscode.window.showErrorMessage(`AtariCode800: ${e.message}`);
    return;
  }
  for (const f of gen.files) {
    const p = path.join(dir, f.path);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, f.content);
  }
  if (gen.notes.length) vscode.window.showWarningMessage('AtariCode800: ' + gen.notes.join(' '));

  const source = path.join(dir, 'src', langPick.lang === 'c' ? 'main.c' : 'main.s');
  const pick = await vscode.window.showInformationMessage(
    `Created ${name} (${langPick.label}, ${targetPick.label}). Open it, then use Run in Emulator Screen.`, 'Open Project', 'Open in New Window');
  if (pick) {
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(dir), pick === 'Open in New Window');
  } else {
    await vscode.window.showTextDocument(vscode.Uri.file(source));
  }
}

module.exports = { newProject, readStockConfigs };
