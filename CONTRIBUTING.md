# Contributing

```sh
npm install
npm test            # smoke suite + grammar tokenization
npm run smoke       # behavioural checks only
npm run package     # build a .vsix (requires vsce)
```

## The vendored tokenizer

`python/` holds a **real copy** of the Python tokenizer, not a symlink: a
`.vsix` cannot contain a link that escapes the extension root. Its canonical
home is the Sublime plugin in the [`6502-Tools`][tools] repo, where the corpus
gate and the ROM-reference harnesses live.

```sh
npm run sync:check  # report drift against the canonical copy
npm run sync        # copy it in and verify it runs standalone
```

Only the seven files the tokenizer actually imports are vendored; the
development scripts around it stay in `6502-Tools`.

[tools]: https://github.com/thinkyhead/6502-Tools

