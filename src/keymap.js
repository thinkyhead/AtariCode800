/**
 * Host keyboard -> Atari input.
 *
 * Printable characters go through the emulator's `type` command (it knows the
 * Atari keyboard layout). Editing/control keys use raw Atari key codes (hex,
 * from atari800's akey.h). In joystick mode the arrow keys and Space drive
 * port 1 instead.
 *
 * Pure (no `vscode`), so it can be unit-tested.
 */

'use strict';

const SPECIAL = {
  Enter: '0C',
  Backspace: '34',
  Escape: '1C',
  Tab: '2C',
  Delete: 'B4',        // delete character
  ArrowUp: '8E',       // Atari cursor keys are Ctrl+arrow codes
  ArrowDown: '8F',
  ArrowLeft: '86',
  ArrowRight: '87',
  F1: '03', F2: '04', F3: '13', F4: '14',
  Home: '76',          // clear screen (Shift+<)
};

/** Atari key codes for the letters (akey.h AKEY_a..AKEY_z). */
const LETTER = {
  a: 0x3f, b: 0x15, c: 0x12, d: 0x3a, e: 0x2a, f: 0x38, g: 0x3d, h: 0x39, i: 0x0d,
  j: 0x01, k: 0x05, l: 0x00, m: 0x25, n: 0x23, o: 0x08, p: 0x0a, q: 0x2f, r: 0x28,
  s: 0x3e, t: 0x2d, u: 0x0b, v: 0x10, w: 0x2e, x: 0x16, y: 0x2b, z: 0x17,
};
const CTRL = 0x80;

const hex = (n) => n.toString(16).toUpperCase().padStart(2, '0');

/**
 * @param {{key:string, shiftKey?:boolean, ctrlKey?:boolean}} ev
 * @returns {{kind:'type', text:string} | {kind:'key', hex:string} | null}
 */
function keyboardAction(ev) {
  const key = ev.key;
  if (ev.ctrlKey && key.length === 1 && LETTER[key.toLowerCase()] !== undefined) {
    return { kind: 'key', hex: hex(CTRL | LETTER[key.toLowerCase()]) };
  }
  if (SPECIAL[key]) return { kind: 'key', hex: SPECIAL[key] };
  if (key.length === 1 && !ev.ctrlKey) {
    return { kind: 'type', text: key === '\\' ? '\\\\' : key };
  }
  return null;
}

/**
 * Joystick state from the set of held keys (event.key values).
 * @returns {{dir:string, fire:boolean}}
 */
function joystickState(held) {
  const up = held.has('ArrowUp'), down = held.has('ArrowDown');
  const left = held.has('ArrowLeft'), right = held.has('ArrowRight');
  let dir = 'c';
  if (up && left) dir = 'ul';
  else if (up && right) dir = 'ur';
  else if (down && left) dir = 'll';
  else if (down && right) dir = 'lr';
  else if (up) dir = 'u';
  else if (down) dir = 'd';
  else if (left) dir = 'l';
  else if (right) dir = 'r';
  return { dir, fire: held.has(' ') || held.has('z') || held.has('Z') };
}

const JOY_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ', 'z', 'Z']);

module.exports = { keyboardAction, joystickState, JOY_KEYS, LETTER, SPECIAL };
