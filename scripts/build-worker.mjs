// Zero-dependency Verity Worker bundler.
// Preserves the original node:crypto imports and relies on Workers nodejs_compat.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const staticFiles = {};
for (const [file, route] of [
  ['public/index.html', '/index.html'],
  ['public/styles.css', '/styles.css'],
  ['public/app.js', '/app.js'],
  ['public/favicon.svg', '/favicon.svg'],
]) {
  staticFiles[route] = read(file);
}

function transform(name) {
  let out = read('src/' + name + '.mjs').split('\n').filter((line) => !line.startsWith('//')).join('\n');
  out = out.replace(/^import .*;\n/gm, '');
  out = out.replace(/^export /gm, '');
  out = out.replace(/\bprocess\.env\b/g, 'WORKER_ENV');
  out = out.replace(/\bMAX_ATTEMPTS\b/g, 'MAX_ATTEMPTS_' + name.toUpperCase());
  if (name === 'agent') {
    out = out.replace(/^const HERE = .*$/m, '');
    out = out.replace(/^const ROOT = .*$/m, '');
    out = out.replace(/^const FIXTURE_PATH = .*$/m, '');
    out = out.replace(
      /let fixtureCache = null;\nfunction loadFixture\(file = FIXTURE_PATH\) \{[\s\S]*?\n\}/,
      'let fixtureCache = null;\nfunction loadFixture() { return INLINE_FIXTURE; }'
    );
  }
  if (/node:[a-z]{4,}|\bfs\.|\bpath\.|fileURLToPath|__dirname/.test(out)) {
    throw new Error('unsupported runtime dependency in ' + name);
  }
  return out;
}

const modules = ['provenance', 'policy', 'coingecko', 'solana', 'agent'].map(transform);
const fixture = JSON.parse(read('fixtures/demo-snapshot.json'));

const header = [
  'const Buffer = globalThis.Buffer;',
  'const { createHash, createPublicKey, verify: cryptoVerify, generateKeyPairSync, sign: cryptoSign } = globalThis.process.getBuiltinModule("node:crypto");',
  'const __verityRuntime = { Buffer, createHash, createPublicKey, cryptoVerify, generateKeyPairSync, cryptoSign };',
  'const WORKER_ENV = {};',
  'const INLINE_FIXTURE = ' + JSON.stringify(fixture) + ';',
  'const STATIC_FILES = ' + JSON.stringify(staticFiles) + ';',
].join('\n');

const template = read('cloudflare/worker.mjs');
const worker = [
  header,
  ...modules,
  template,
].join('\n\n');

const finalWorker = worker;
if (finalWorker.length > 2_500_000) throw new Error('worker exceeds conservative size budget');
fs.writeFileSync(path.join(ROOT, 'dist/worker.mjs'), finalWorker);
console.log('wrote dist/worker.mjs (' + finalWorker.length + ' bytes, ' + (Buffer.byteLength(finalWorker) / 1024).toFixed(1) + ' KiB)');
