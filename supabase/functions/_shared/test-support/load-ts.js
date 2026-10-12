/* Loads Edge Function TypeScript into node --test. Types are stripped (node:module), and each
   relative "./x.ts" import is pointed at the stripped copy of that file, so a module that imports
   another runs here the way Deno runs it. The copies go to a temporary folder, removed on exit.
   Only modules without npm: or remote imports can be loaded this way, which is why the signing
   (node-forge) and the database (fetch) are passed in rather than imported. */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { stripTypeScriptTypes } = require('node:module');

const FUNCTIONS = path.resolve(__dirname, '..', '..');
let outDir = null;

function target(file) {
  return path.join(outDir, path.relative(FUNCTIONS, file)).replace(/\.ts$/, '.mjs');
}

function copy(file, done) {
  if (done.has(file)) return;
  done.add(file);
  const source = stripTypeScriptTypes(fs.readFileSync(file, 'utf8'));
  const code = source.replace(/(from\s*)(['"])(\.\.?\/[^'"]+)\.ts\2/g, (match, keyword, quote, rel) => {
    copy(path.resolve(path.dirname(file), rel + '.ts'), done);
    return keyword + quote + rel + '.mjs' + quote;
  });
  const out = target(file);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, code);
}

/* import() of a TypeScript file under supabase/functions, by its path relative to that folder. */
async function loadTs(relative) {
  if (!outDir) {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-ts-'));
    process.on('exit', () => fs.rmSync(outDir, { recursive: true, force: true }));
  }
  const file = path.join(FUNCTIONS, relative);
  copy(file, new Set());
  return import(pathToFileURL(target(file)).href);
}

module.exports = { loadTs };
