// Verity test suite — node --test test/verity.test.mjs
// Zero dependencies. Every test names the failure it prevents.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';

import { SourceLedger, ProvenanceError, auditGrounded, memoHash, sha256Hex, canonicalize } from '../src/provenance.mjs';
import { runDiligence, runScout, serializeMemo, loadFixture, AS_OF } from '../src/agent.mjs';
import { base58Encode, base58Decode, policyMessage, parsePolicyMessage, verifyPolicyReceipt, buildMemoTransaction, MEMO_PROGRAM_ID } from '../src/policy.mjs';
import { CoinGeckoClient, redact, resolveMode } from '../src/coingecko.mjs';
import { SolanaClient, parseMintAccount, holderConcentration } from '../src/solana.mjs';
import { createServer } from '../src/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const JTO = 'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL';

function signedReceipt({ message, tamperMessage = null }) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const address = base58Encode(rawPub);
  const signature = base58Encode(cryptoSign(null, Buffer.from(message, 'utf8'), privateKey));
  return { address, signature, tampered: tamperMessage ? base58Encode(cryptoSign(null, Buffer.from(tamperMessage, 'utf8'), privateKey)) : null };
}

// ---------------------------------------------------------------------------
// 1. Determinism
// ---------------------------------------------------------------------------
test('MODE=demo is byte-identical across runs and hashes to the same SHA-256', async () => {
  const a = await runDiligence({ mint: JUP, mode: 'demo' });
  const b = await runDiligence({ mint: JUP, mode: 'demo' });
  assert.equal(serializeMemo(a.memo), serializeMemo(b.memo), 'two demo runs must serialize identically');
  assert.equal(a.memo.policy.memo_sha256, b.memo.policy.memo_sha256);
  assert.match(a.memo.policy.memo_sha256, /^[0-9a-f]{64}$/);
  assert.equal(a.memo.policy.memo_sha256, memoHash(a.memo), 'stored hash must equal recomputed canonical hash');
  assert.equal(a.memo.as_of, AS_OF);
  assert.equal(a.memo.meta.demo, true);
  assert.equal(a.memo.audit.ok, true);
});

test('demo hashes differ per token and all three fixtures audit cleanly', async () => {
  const hashes = new Set();
  for (const mint of [JUP, BONK, JTO]) {
    const { memo } = await runDiligence({ mint, mode: 'demo' });
    assert.equal(memo.audit.ok, true, `${memo.token.symbol} audit failed`);
    assert.equal(memo.provenance.refusals.length, 0, `${memo.token.symbol} should have no refused claims`);
    hashes.add(memo.policy.memo_sha256);
  }
  assert.equal(hashes.size, 3, 'distinct tokens must not collide on memo hash');
});

test('demo mode opens no sockets (all records are fixture-sourced)', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('network forbidden in demo'); };
  try {
    const { memo } = await runDiligence({ mint: JUP, mode: 'demo' });
    assert.equal(calls, 0, 'demo mode must not call fetch');
    for (const record of memo.provenance.records) {
      assert.match(record.source, /demo-fixture|verity:model/, `unexpected source in demo: ${record.source}`);
      assert.equal(record.fetched_at, AS_OF);
    }
  } finally {
    globalThis.fetch = original;
  }
});

// ---------------------------------------------------------------------------
// 2. Strict provenance
// ---------------------------------------------------------------------------
test('SourceLedger rejects an unsourced or malformed numeric record', () => {
  const ledger = new SourceLedger({ mode: 'demo', asOf: AS_OF });
  const base = { record_id: 'x.1', value: 1, unit: 'USD', source: 's', endpoint: 'e', fetched_at: AS_OF, slot_or_block: 1 };
  assert.throws(() => ledger.add({ ...base, endpoint: undefined }), ProvenanceError);
  assert.throws(() => ledger.add({ ...base, record_id: 'x.2', source: '' }), ProvenanceError);
  assert.throws(() => ledger.add({ ...base, record_id: 'x.3', value: '1.00' }), ProvenanceError, 'strings are not numeric claims');
  assert.throws(() => ledger.add({ ...base, record_id: 'x.4', value: NaN }), ProvenanceError);
  assert.throws(() => ledger.add({ ...base, record_id: 'x.5', fetched_at: 'yesterday' }), ProvenanceError);
  assert.throws(() => ledger.add({ ...base, record_id: 'x.6', slot_or_block: undefined }), ProvenanceError);
});

test('a metric with no source record is refused, never rendered as a number', () => {
  const ledger = new SourceLedger({ mode: 'demo', asOf: AS_OF });
  const metric = ledger.metric({ key: 'ghost', label: 'Ghost', recordId: 'does.not.exist' });
  assert.equal(metric.unavailable, true);
  assert.equal(metric.value, null);
  assert.equal(metric.display, 'unavailable');
  assert.match(metric.reason, /refused/);
});

test('auditGrounded catches a fabricated number injected into a finished memo', async () => {
  const { memo, ledger } = await runDiligence({ mint: JUP, mode: 'demo' });
  const tampered = structuredClone(memo);
  const target = tampered.metrics.find((m) => m.key === 'price');
  target.value = 999.99;
  const audit = auditGrounded(tampered, ledger);
  assert.equal(audit.ok, false);
  assert.ok(audit.problems.some((p) => p.includes('price')), 'audit must name the fabricated metric');
});

test('every numeric memo metric resolves to a matching ledger record and parent chain', async () => {
  const { memo, ledger } = await runDiligence({ mint: JUP, mode: 'demo' });
  const ids = new Set(memo.provenance.records.map((r) => r.record_id));
  for (const metric of memo.metrics.filter((m) => typeof m.value === 'number')) {
    assert.ok(ids.has(metric.record_id), `metric ${metric.key} cites missing record ${metric.record_id}`);
    const record = ledger.get(metric.record_id);
    assert.equal(record.value, metric.value);
    assert.equal(record.unit, metric.unit);
    assert.equal(record.endpoint, metric.endpoint);
    for (const parent of record.derived_from ?? []) {
      assert.ok(ids.has(parent), `derived record ${record.record_id} cites missing parent ${parent}`);
    }
  }
});

test('canonical hashing is order-independent for object keys but sensitive to values', () => {
  assert.equal(canonicalize({ b: 1, a: 2 }), canonicalize({ a: 2, b: 1 }));
  assert.notEqual(sha256Hex({ a: 1 }), sha256Hex({ a: 2 }));
  assert.match(sha256Hex('verity'), /^[0-9a-f]{64}$/);
});

// ---------------------------------------------------------------------------
// 3. Ed25519 policy receipts
// ---------------------------------------------------------------------------
test('valid Ed25519 policy receipt verifies; tampered memo hash fails', () => {
  const memoSha = 'a'.repeat(64);
  const message = policyMessage({ mint: JUP, riskProfile: 'balanced', timestamp: AS_OF, memoSha256: memoSha });
  const { address, signature, tampered } = signedReceipt({ message, tamperMessage: message.replace(/a{64}$/, 'b'.repeat(64)) });
  const ok = verifyPolicyReceipt({ address, message, signature });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.parsed.memo_sha256, memoSha);
  const bad = verifyPolicyReceipt({ address, message: message.replace(/a{64}$/, 'b'.repeat(64)), signature });
  assert.equal(bad.ok, false, 'tampered memo hash must not verify');
  const swapped = verifyPolicyReceipt({ address, message, signature: tampered });
  assert.equal(swapped.ok, false, 'signature over another message must not verify');
  const wrongKey = signedReceipt({ message });
  const wrongAddress = verifyPolicyReceipt({ address: wrongKey.address, message, signature });
  assert.equal(wrongAddress.ok, false, 'another wallet must not verify');
});

test('policy message parsing rejects malformed prefixes and risk profiles', () => {
  const msg = policyMessage({ mint: JUP, riskProfile: 'conservative', timestamp: AS_OF, memoSha256: 'c'.repeat(64) });
  assert.equal(parsePolicyMessage(msg).risk_profile, 'conservative');
  assert.throws(() => parsePolicyMessage(msg.replace('verity:policy:v1', 'evil:policy:v1')));
  assert.throws(() => policyMessage({ mint: JUP, riskProfile: 'yolo', timestamp: AS_OF, memoSha256: 'c'.repeat(64) }));
  assert.throws(() => policyMessage({ mint: 'not-a-mint', riskProfile: 'balanced', timestamp: AS_OF, memoSha256: 'c'.repeat(64) }));
});

test('base58 round-trips Solana addresses and the memo transaction is unsigned', () => {
  assert.equal(base58Encode(base58Decode(JUP)), JUP);
  assert.equal(base58Decode(JUP).length, 32);
  assert.throws(() => base58Decode('0OIl'));
  const tx = buildMemoTransaction({ payer: JUP, memo: 'verity:policy:v1|demo', recentBlockhash: '11111111111111111111111111111111' });
  assert.equal(tx.program_id, MEMO_PROGRAM_ID);
  assert.equal(tx.format, 'legacy-message-unsigned');
  const bytes = Buffer.from(tx.transaction, 'base64');
  assert.ok(bytes.includes(Buffer.from('verity:policy:v1|demo')));
  assert.ok(!tx.transaction.includes('signature'), 'builder must not invent a signature');
  // Legacy message: header(3) + keyCount(1) + 64 key bytes + blockhash(32) + ixCount(1) => instruction starts at 101.
  const ixOffset = 3 + 1 + 64 + 32 + 1;
  assert.equal(bytes[ixOffset], 1, 'memo program must be account index 1');
  assert.equal(bytes[ixOffset + 1], 1, 'instruction must reference one account');
  assert.equal(bytes[ixOffset + 2], 0, 'memo instruction account must be payer index 0');
});

// ---------------------------------------------------------------------------
// 4. HTTP surface
// ---------------------------------------------------------------------------
test('committed worker bundle is rebuilt from current sources and has no stale health config', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.build, 'node scripts/build-worker.mjs');
  const committed = fs.readFileSync(path.join(ROOT, 'dist/worker.mjs'), 'utf8');
  const workerSource = path.join(ROOT, 'dist/worker.mjs');
  const before = fs.statSync(workerSource).mtimeMs;
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts/build-worker.mjs')], { cwd: ROOT, stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error('worker build failed')));
  });
  const rebuilt = fs.readFileSync(workerSource, 'utf8');
  assert.equal(rebuilt, committed, 'dist/worker.mjs must be regenerated from current sources');
  assert.ok(rebuilt.includes('solanaRpcChain({ primary: env.SOLANA_RPC_URL })'));
  assert.ok(!rebuilt.includes("env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com'"));
});

test('Cloudflare worker health reports the effective primary and fallback Solana RPC chain', async () => {
  const build = await import('../scripts/build-worker.mjs');
  assert.ok(build);
  const workerSource = fs.readFileSync(path.join(ROOT, 'dist/worker.mjs'), 'utf8');
  const workerModule = await import('data:text/javascript;base64,' + Buffer.from(workerSource).toString('base64'));
  const request = new Request('https://verity.example/api/health?mode=live');
  const response = await workerModule.default.fetch(request, {
    SOLANA_RPC_URL: 'https://solana-rpc.publicnode.com',
  }, {});
  assert.equal(response.status, 200);
  const health = await response.json();
  assert.equal(health.solana.rpc, 'https://solana-rpc.publicnode.com');
  assert.deepEqual(health.solana.failover_rpcs, [
    'https://api.mainnet-beta.solana.com',
    'https://solana.api.pocket.network',
  ]);
});

test('live Solana RPC fails over per method when the primary RPC blocks or is rate-limited', async () => {
  const JUP_LIVE = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
  const calls = [];
  const primary = 'https://primary-rpc.example';
  const fallback = 'https://api.mainnet-beta.solana.com';
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    const request = JSON.parse(init.body);
    calls.push({ target, method: request.method });
    if (target === primary) {
      const message = request.method === 'getTokenSupply'
        ? 'Indexed requests require a personal token'
        : 'Request blocked';
      return new Response(JSON.stringify({ error: { code: -32602, message } }), { status: 403, headers: { 'content-type': 'application/json' } });
    }
    if (target === fallback && request.method === 'getTokenSupply') {
      return new Response(JSON.stringify({ result: { context: { slot: 479000000 }, value: { amount: '6861485377345128', decimals: 6, uiAmount: 6861485377.345128, uiAmountString: '6861485377.345128' } } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target === fallback && request.method === 'getTokenLargestAccounts') {
      return new Response(JSON.stringify({ result: { context: { slot: 479000000 }, value: [
        { address: '11111111111111111111111111111111', amount: '1000000000', decimals: 6, uiAmount: 1000, uiAmountString: '1000' },
        { address: '11111111111111111111111111111112', amount: '900000000', decimals: 6, uiAmount: 900, uiAmountString: '900' },
      ] } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected RPC call ${target} ${request.method}`);
  };
  const sol = new SolanaClient({
    mode: 'live',
    rpcUrl: primary,
    fallbackRpcUrls: [fallback],
    fetchImpl,
    timeoutMs: 1000,
  });

  const supply = await sol.getTokenSupply(JUP_LIVE);
  const holders = await sol.getTokenLargestAccounts(JUP_LIVE);
  assert.equal(supply.ok, true);
  assert.equal(supply.endpoint, fallback);
  assert.equal(supply.result.value.uiAmountString, '6861485377.345128');
  assert.equal(holders.ok, true);
  assert.equal(holders.endpoint, fallback);
  assert.equal(holders.result.value.length, 2);
  assert.deepEqual(calls.map((c) => c.method), ['getTokenSupply', 'getTokenSupply', 'getTokenLargestAccounts', 'getTokenLargestAccounts']);
  assert.equal(calls[0].target, primary);
  assert.equal(calls[1].target, fallback);
  assert.equal(calls[2].target, primary);
  assert.equal(calls[3].target, fallback);
});

test('HTTP API returns valid JSON and the UI serves real HTML', async (t) => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.mode, 'demo');
  assert.equal(health.coingecko.key_configured, false);
  assert.equal(health.coingecko.rate_limit_per_min, 390);

  const memoRes = await fetch(`${base}/api/diligence?mint=${JUP}`);
  assert.equal(memoRes.status, 200);
  const memo = await memoRes.json();
  assert.match(memo.policy.memo_sha256, /^[0-9a-f]{64}$/);
  assert.equal(memo.audit.ok, true);
  assert.ok(memo.metrics.length >= 20);

  const badMint = await fetch(`${base}/api/diligence?mint=nope`);
  assert.equal(badMint.status, 400);

  const scout = await (await fetch(`${base}/api/scout`)).json();
  assert.ok(Array.isArray(scout.candidates));
  assert.ok(scout.candidates.length > 0);
  assert.ok(scout.candidates[0].record_ids.liquidity);

  const prepRes = await fetch(`${base}/api/policy/prepare`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mint: JUP, risk_profile: 'balanced', memoSha256: memo.policy.memo_sha256 }),
  });
  const prep = await prepRes.json();
  assert.equal(prep.ok, true);
  const { address, signature } = signedReceipt({ message: prep.message });
  const verify = await (await fetch(`${base}/api/policy/verify`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address, message: prep.message, signature }),
  })).json();
  assert.equal(verify.ok, true, verify.error);

  const tampered = await (await fetch(`${base}/api/policy/verify`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address, message: prep.message.replace(/[0-9a-f]{64}$/, '0'.repeat(64)), signature }),
  })).json();
  assert.equal(tampered.ok, false);

  const demoSign = await (await fetch(`${base}/api/policy/demo-sign`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mint: JUP, risk_profile: 'conservative' }),
  })).json();
  assert.equal(demoSign.ok, true);
  assert.equal(demoSign.verified, true);
  assert.equal(demoSign.tamper_rejected, true);
  assert.equal(demoSign.ephemeral, true);

  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /Data powered by CoinGecko/);
  assert.match(html, /Provenance/);
  assert.match(html, /Phantom/);
  assert.match(html, /<script type="module" src="\/app\.js">/);
  const css = await fetch(`${base}/styles.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);
  const traversal = await fetch(`${base}/../package.json`);
  assert.notEqual(traversal.status, 200, 'path traversal must not serve package.json');
});

// ---------------------------------------------------------------------------
// 5. Live smoke test (never fails the offline suite)
// ---------------------------------------------------------------------------
test('live Solana RPC + GeckoTerminal smoke test degrades gracefully', async (t) => {
  const cg = new CoinGeckoClient({ mode: 'live', timeoutMs: 8000 });
  const sol = new SolanaClient({ mode: 'live', timeoutMs: 8000 });
  const [identity, account, supply] = await Promise.all([cg.tokenInfo(JUP), sol.getAccountInfo(JUP), sol.getTokenSupply(JUP)]);
  const failures = [identity, account, supply].filter((r) => !r.ok);
  if (failures.length) {
    // Public endpoints rate-limit; graceful degradation is the required behavior.
    for (const failure of failures) {
      assert.equal(typeof failure.error, 'string');
      assert.ok(failure.error.length > 0);
    }
    t.diagnostic(`live sources unavailable (graceful): ${failures.map((f) => `${f.endpoint ?? f.method}: ${f.error}`).join(' | ')}`);
    return;
  }
  assert.equal(identity.data.data.attributes.address, JUP);
  const parsed = parseMintAccount(account.result);
  assert.equal(parsed.available, true);
  assert.equal(parsed.decimals, 6);
  assert.ok(Number(supply.result.value.amount) > 0);
  t.diagnostic(`live OK: JUP supply ${supply.result.value.uiAmountString} at slot ${account.result.context.slot}`);
});

test('live agent run with no key still emits a provenance-complete memo or explicit refusals', async (t) => {
  const { memo } = await runDiligence({ mint: JUP, mode: 'live', env: { MODE: 'live', SOLANA_RPC_URL: 'https://api.mainnet-beta.solana.com', HTTP_TIMEOUT_MS: '8000' } });
  assert.equal(memo.mode, 'live');
  assert.equal(memo.audit.ok, true, 'live memo must still pass the provenance audit');
  for (const metric of memo.metrics) {
    if (typeof metric.value === 'number') assert.ok(metric.record_id, `${metric.key} is numeric but uncited`);
    else assert.equal(metric.unavailable, true, `${metric.key} must be explicitly unavailable`);
  }
  t.diagnostic(`live memo verdict=${memo.verdict} sourced=${memo.metrics.filter((m) => !m.unavailable).length}/${memo.metrics.length} refusals=${memo.provenance.refusals.length}`);
});

// ---------------------------------------------------------------------------
// 6. Secret hygiene
// ---------------------------------------------------------------------------
test('no API keys, secrets, or private keys are committed', () => {
  const skipDirs = new Set(['.git', 'node_modules', 'cache', 'coverage']);
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (entry.name === 'demo-snapshot.json') continue; // public market data only
      const text = fs.readFileSync(full, 'utf8');
      const rel = path.relative(ROOT, full);
      const keyPrefix = ['C', 'G', '-'].join('');
      if (new RegExp('\\b' + keyPrefix + '[A-Za-z0-9]{20,}').test(text)) offenders.push(`${rel}: CoinGecko key pattern`);
      if (/x-cg-pro-api-key\s*[:=]\s*["']?[A-Za-z0-9]{15,}/i.test(text)) offenders.push(`${rel}: inline pro key`);
      if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text)) offenders.push(`${rel}: private key block`);
      if (/eyJhbGciOi[A-Za-z0-9_-]{20,}/.test(text)) offenders.push(`${rel}: JWT`);
    }
  };
  walk(ROOT);
  assert.deepEqual(offenders, []);
  const envExample = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  assert.match(envExample, /COINGECKO_API_KEY=\s*$/m, 'example key must be blank');
  const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(ignore, /^\.env$/m);
});

test('redact() strips a key from headers, URLs and error strings', () => {
  const key = ['CG', 'abcdef1234567890', 'ABCDEF'].join('-');
  const text = `x-cg-pro-api-key: ${key} https://pro-api.coingecko.com/api/v3/x?x_cg_pro_api_key=${key}`;
  const clean = redact(text, key);
  assert.ok(!clean.includes(key));
  assert.match(clean, /\[REDACTED\]/);
  assert.throws(() => resolveMode({ MODE: 'production' }));
});

test('holder concentration math is exact and labels accounts, not owners', () => {
  const supply = '1000';
  const largest = { value: [
    { address: 'a', amount: '300' }, { address: 'b', amount: '200' }, { address: 'c', amount: '100' },
  ] };
  const result = holderConcentration(largest, supply);
  assert.equal(result.available, true);
  assert.equal(result.top1_pct, 30);
  assert.equal(result.top5_pct, 60);
  assert.equal(result.top10_pct, 60);
  assert.equal(holderConcentration({ value: [] }, supply).available, false);
  assert.equal(holderConcentration(largest, null).available, false);
});
