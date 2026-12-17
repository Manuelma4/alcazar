#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Fail when any text file contains bidirectional controls or invisible
// characters (Trojan Source, CVE-2021-42574). The only exempt file is the
// intentional Watchtower sample in examples/vulnerable/.
//
//   node scripts/check-unicode.mjs [root]

import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, sep } from 'node:path';

if (process.argv.length > 3) {
  console.error('usage: node scripts/check-unicode.mjs [root]');
  process.exit(2);
}
const root = process.argv[2] ?? process.cwd();
const SKIP_DIRS = new Set(['.git', 'node_modules', 'build', 'var']);
const TEXT = new Set(['.mjs', '.js', '.json', '.md', '.html', '.css', '.svg', '.yml', '.yaml', '.sh', '.cob', '.cbl',
  '.cpy', '.f90', '.f', '.for', '.h', '.c', '.txt', '.webmanifest', '']);
const EXEMPT = /^examples\/vulnerable\/trojan_source\.[a-z]+$/;
// Unicode properties, spelled in ASCII: every bidirectional control (marks,
// embeddings, overrides, isolates) and every default-ignorable code point
// (zero-width characters, soft hyphen, fillers, variation selectors, tags,
// the BOM). No invisible character appears in this file, and no tool that
// "helpfully" decodes escapes can corrupt the list.
const SUSPICIOUS = /^[\p{Bidi_Control}\p{Default_Ignorable_Code_Point}]$/u;
const isSuspicious = (code) => SUSPICIOUS.test(String.fromCodePoint(code));

function scanError(error) {
  const name = relative(root, error.path ?? root) || '.';
  console.error(`check-unicode: cannot scan ${name} (${error.code ?? 'I/O error'})`);
  process.exit(2);
}

async function* files(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(scanError)) {
    if (entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* files(path);
    } else if (entry.isFile() && TEXT.has(extname(entry.name).toLowerCase())) {
      yield path;
    }
  }
}

// Preserve a leading BOM so it is checked like any other invisible character.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
let problems = 0;
let invalidEncoding = false;
for await (const path of files(root)) {
  const name = relative(root, path).split(sep).join('/');
  if (EXEMPT.test(name)) continue;
  const bytes = await readFile(path).catch(scanError);
  let text;
  try {
    text = utf8.decode(bytes);
  } catch {
    console.error(`${name}: invalid UTF-8`);
    invalidEncoding = true;
    continue;
  }
  text.split('\n').forEach((line, index) => {
    let column = 0;
    for (const char of line) {
      column += 1;
      const code = char.codePointAt(0);
      if (!isSuspicious(code)) continue;
      problems += 1;
      const hex = code.toString(16).toUpperCase().padStart(4, '0');
      console.error(`${name}:${index + 1}:${column}: U+${hex} (bidirectional or invisible character)`);
    }
  });
}
if (problems > 0) {
  console.error(`check-unicode: ${problems} suspicious character(s) found`);
}
if (problems > 0 || invalidEncoding) process.exit(1);
console.log('check-unicode: no bidirectional or invisible characters');
