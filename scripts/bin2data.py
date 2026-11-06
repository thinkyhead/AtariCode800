#!/usr/bin/env python3
"""Turn a binary (machine-code routine, data) into text you can paste into a program.

    bin2data.py FORMAT FILE [options] > out

    carray   C source: a byte array and its size
    usr      Atari BASIC: the bytes as a string literal for USR(ADR(...)), UTF-8 "ULST" text
    data     Atari BASIC: DATA statements of decimal numbers and a POKE loader, with a checksum
    hex      Atari BASIC: DATA statements of hex text with a checksum per line (type-in style)

Options:
    --name NAME    identifier for the C array / the BASIC variable (default: from the file name)
    --addr ADDR    where data/hex loaders POKE the bytes (default 1536, the start of page 6;
                   $HEX and 0xHEX are accepted)
    --line N       first BASIC line number (default 100)       --step N   line step (default 10)
    --per N        bytes per DATA line (data 16, hex 16)
    --string VAR   string variable used when usr needs several pieces (default C$)

The usr format cannot hold a double quote ($22) or an end-of-line ($9B): a string literal
cannot contain them. The tool says where they are; use `data` or `hex` for such code.

Used by projects made with "New Atari Project" (tools/bin2data.py) and by the
"Convert Binary to Data" command.
"""
import os
import re
import sys

LITERAL_MAX = 90          # characters of one string literal that still fit a 120-character BASIC line
CANNOT_EMBED = {0x22: 'a double quote', 0x9B: 'an end-of-line'}


def utf_char(c):
    """ATASCII byte -> the character a ULST file uses for it inside a string.

    Plain ASCII where it looks right; otherwise the private-use character U+E000 + byte
    (inverse video U+E080 + byte): the same mapping as atascii.py and the editor's Atari font."""
    b = c & 0x7F
    if b <= 0x1F or b == 0x60 or c >= 0x7B:
        return chr((0xE080 if c & 0x80 else 0xE000) + b)
    return chr(c)


def from_utf_char(ch):
    """Inverse of utf_char (for tests and for checking a pasted literal)."""
    o = ord(ch)
    if 0xE000 <= o <= 0xE0FF:
        return (0x80 if o >= 0xE080 else 0) | (o & 0x7F)
    return o


def ident(name, upper=False):
    s = re.sub(r'[^A-Za-z0-9_]', '_', os.path.splitext(os.path.basename(name))[0])
    if not s or s[0].isdigit():
        s = '_' + s
    return s.upper() if upper else s


def parse_addr(s):
    s = str(s).strip()
    if s.startswith('$'):
        return int(s[1:], 16)
    if s.lower().startswith('0x'):
        return int(s, 16)
    return int(s)


def carray(data, o):
    name = ident(o['name'] or o['file'])
    out = ['/* %s: %d bytes */' % (os.path.basename(o['file']), len(data)),
           '#define %s_SIZE %d' % (name.upper(), len(data)),
           'static const unsigned char %s[%s_SIZE] = {' % (name.lower(), name.upper())]
    for i in range(0, len(data), 12):
        out.append('    ' + ', '.join('0x%02X' % b for b in data[i:i + 12]) + (',' if i + 12 < len(data) else ''))
    out.append('};')
    return '\n'.join(out) + '\n'


def usr(data, o):
    bad = [(i, b) for i, b in enumerate(data) if b in CANNOT_EMBED]
    if bad:
        where = ', '.join('offset %d ($%02X, %s)' % (i, b, CANNOT_EMBED[b]) for i, b in bad[:8])
        raise ValueError('%d byte(s) cannot go inside a BASIC string literal: %s%s. '
                         'Change the code to avoid them, or use the data or hex format.'
                         % (len(bad), where, ' ...' if len(bad) > 8 else ''))
    var = ident(o['name'] or o['file'], upper=True)
    sv = o['string']
    chars = ''.join(utf_char(b) for b in data)
    ln, step = o['line'], o['step']
    out = ['; %s: %d bytes for USR. The code must be relocatable.' % (os.path.basename(o['file']), len(data))]
    if len(chars) <= LITERAL_MAX:
        out.append('%d %s=ADR("%s")' % (ln, var, chars))
    else:
        out.append('%d DIM %s(%d):%s=""' % (ln, sv, len(data), sv))
        for i in range(0, len(chars), LITERAL_MAX):
            ln += step
            out.append('%d %s(LEN(%s)+1)="%s"' % (ln, sv, sv, chars[i:i + LITERAL_MAX]))
        ln += step
        out.append('%d %s=ADR(%s)' % (ln, var, sv))
    out.append('; Call it with X=USR(%s, arguments...)' % var)
    return '\n'.join(out) + '\n'


def data(data_, o):
    addr, ln, step = o['addr'], o['line'], o['step']
    per = o['per'] or 16
    rows = [data_[i:i + per] for i in range(0, len(data_), per)]
    out = ['; %s: %d bytes, POKEd at %d ($%04X)' % (os.path.basename(o['file']), len(data_), addr, addr)]
    out.append('%d FOR I=0 TO %d:READ B:S=S+B:POKE %d+I,B:NEXT I' % (ln, len(data_) - 1, addr)); ln += step
    out.append('%d READ C:IF C<>S THEN PRINT "CHECKSUM ERROR":END' % ln); ln += step
    for r in rows:
        out.append('%d DATA %s' % (ln, ','.join(str(b) for b in r))); ln += step
    out.append('%d DATA %d' % (ln, sum(data_)))
    return '\n'.join(out) + '\n'


def hexlines(data_, o):
    addr, ln, step = o['addr'], o['line'], o['step']
    per = o['per'] or 16
    rows = [data_[i:i + per] for i in range(0, len(data_), per)]
    out = ['; %s: %d bytes in %d DATA lines of hex text, POKEd at %d ($%04X)'
           % (os.path.basename(o['file']), len(data_), len(rows), addr, addr),
           '; Each DATA line ends with the sum of its bytes, so a typing mistake names its line.']
    first = ln
    code = [
        'DIM H$(%d)' % (per * 2),
        'A=%d' % addr,
        'FOR R=1 TO %d:READ H$,K:T=0' % len(rows),
        'FOR J=1 TO LEN(H$) STEP 2',
        'D=ASC(H$(J,J))-48:IF D>9 THEN D=D-7',
        'E=ASC(H$(J+1,J+1))-48:IF E>9 THEN E=E-7',
        'B=D*16+E:POKE A,B:A=A+1:T=T+B:NEXT J',
        'IF T<>K THEN PRINT "CHECKSUM ERROR IN DATA LINE ";R:END',
        'NEXT R',
    ]
    for c in code:
        out.append('%d %s' % (ln, c)); ln += step
    for r in rows:
        out.append('%d DATA %s,%d' % (ln, ''.join('%02X' % b for b in r), sum(r))); ln += step
    return '\n'.join(out) + '\n'


FORMATS = {'carray': carray, 'usr': usr, 'data': data, 'hex': hexlines}


def main(argv):
    if len(argv) < 3 or argv[1] not in FORMATS:
        sys.stderr.write(__doc__)
        return 2
    fmt, path = argv[1], argv[2]
    o = {'file': path, 'name': None, 'addr': 1536, 'line': 100, 'step': 10, 'per': None, 'string': 'C$'}
    i = 3
    try:
        while i < len(argv):
            k = argv[i]
            if k not in ('--name', '--addr', '--line', '--step', '--per', '--string') or i + 1 >= len(argv):
                raise ValueError('unknown or incomplete option: %s' % k)
            v = argv[i + 1]
            key = k[2:]
            o[key] = parse_addr(v) if key == 'addr' else (int(v) if key in ('line', 'step', 'per') else v)
            i += 2
        with open(path, 'rb') as f:
            raw = f.read()
        if not raw:
            raise ValueError('%s is empty' % path)
        text = FORMATS[fmt](raw, o)
    except (ValueError, OSError) as e:
        sys.stderr.write('bin2data: %s\n' % e)
        return 1
    sys.stdout.buffer.write(text.encode('utf-8'))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
