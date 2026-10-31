/**
 * Wire format for pictures sent from the extension host to the screen panel.
 *
 * Pixels and palette travel as base64 strings: VSCode may serialize message
 * payloads as JSON, where a Node Buffer becomes {type:'Buffer',data:[...]} and
 * the page would see an empty image. Strings survive any serializer.
 *
 * Pure (no `vscode`), so it can be tested headlessly.
 */

'use strict';

function encodeFrame(f) {
  return { type: 'frame', width: f.width, height: f.height, pixels: Buffer.from(f.pixels).toString('base64') };
}

function encodePalette(pal) {
  return { type: 'palette', data: Buffer.from(pal).toString('base64') };
}

module.exports = { encodeFrame, encodePalette };
