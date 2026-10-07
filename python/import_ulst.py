#!/usr/bin/env python3
"""
import_ulst.py - Convert an Atari BASIC program to Unicode listing (ULST)
text on stdout, for editors to open as a new document.

Usage: import_ulst.py FILE

  FILE.BAS  tokenized program: detokenized with `basic.py --list`
  FILE.LST  ATASCII listing ($9B line ends): converted with atascii.py
            (a .LST that is already UTF-8 text is passed through as-is)

The format is detected from the CONTENT, not the extension: a tokenized
program starts with the 0000 LOMEM word, and ATASCII is not valid UTF-8
(pure ASCII is valid in both and converts to the same text either way).

Exit status 0 with the ULST text on stdout; nonzero with a message on
stderr when the file can't be read or isn't an Atari BASIC program.
"""

import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from atascii import atascii_to_unicode_str      # noqa: E402


def is_tokenized(data: bytes) -> bool:
    """A SAVEd program: LOMEM 0000, VNTP 0100, then ascending table pointers."""
    if len(data) < 14 or data[0:4] != b'\x00\x00\x00\x01':
        return False
    w = [data[i] | (data[i + 1] << 8) for i in range(2, 14, 2)]
    return all(a <= b for a, b in zip(w, w[1:])) and \
        14 + w[-1] - 0x100 <= len(data) + 32


def to_ulst(path: str) -> str:
    data = open(path, 'rb').read()
    if is_tokenized(data):
        r = subprocess.run([sys.executable, '-B', os.path.join(HERE, 'basic.py'),
                            '--list', path], capture_output=True, cwd=HERE)
        text = r.stdout.decode('utf-8', 'replace')
        if r.returncode != 0 or not text.strip():
            raise ValueError((text or r.stderr.decode('utf-8', 'replace')).strip()
                             or 'could not list the program')
        return text
    try:
        text = data.decode('utf-8')             # already Unicode (or plain ASCII)
        return text.replace('\r\n', '\n').replace('\r', '\n')
    except UnicodeDecodeError:
        pass
    if b'\x9b' not in data or not looks_like_listing(data.split(b'\x9b')):
        raise ValueError('neither an ATASCII listing nor a tokenized BASIC program')
    return atascii_to_unicode_str(data)


def looks_like_listing(lines) -> bool:
    """Most non-blank lines start with a line number (host comments allowed)."""
    lines = [l.lstrip() for l in lines if l.strip()]
    if not lines:
        return False
    ok = sum(1 for l in lines if l[:1].isdigit() or l[:1] in (b';', b'#', b'.'))
    return ok * 10 >= len(lines) * 9


def main():
    if len(sys.argv) != 2:
        sys.stderr.write('usage: import_ulst.py FILE\n')
        sys.exit(2)
    try:
        text = to_ulst(sys.argv[1])
    except (OSError, ValueError) as e:
        sys.stderr.write('%s: %s\n' % (os.path.basename(sys.argv[1]), e))
        sys.exit(1)
    if text and not text.endswith('\n'):
        text += '\n'
    sys.stdout.buffer.write(text.encode('utf-8'))


if __name__ == '__main__':
    main()
