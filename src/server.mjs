// Verity HTTP server — zero dependencies.
//
//   MODE=demo npm start   -> offline deterministic fixture mode (default)
//   MODE=live npm start   -> CoinGecko + Solana RPC; missing data is explicit
//
// API
//   GET  /api/health
//   GET  /api/diligence?mint=<base58>
//   GET  /api/scout
//   POST /api/policy/prepare   { mint, risk_profile, memoSha256, payer? }
//   POST /api/policy/verify    { address, message, signature }
//   GET  /api/fixtures         demo preset list

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDiligence, runScout, serializeMemo, loadFixture, AS_OF, AGENT_VERSION } from './agent.mjs';
import { verifyPolicyReceipt, policyMessage, buildMemoTransaction, RISK_PROFILES, MEMO_PROGRAM_ID, base58Encode } from './policy.mjs';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { resolveMode, resolveKey, redact } from './coingecko.mjs';
import { solanaRpcChain } from './solana.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PUBLIC = path.join(ROOT, 'public');
const MODE = resolveMode(process.env);
const PORT = Number(process.env.PORT || 4173);
const STARTED = Date.now();
const KEY = resolveKey(process.env);
const VERSION = '1.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

const demoCache = new Map();

function json(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(payload);
}

function log(line) {
  process.stdout.write(redact(line, KEY) + '\n');
}

async function readJson(req, limit = 16_384) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('request body too large');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('request body must be JSON');
  }
}

function isValidMint(mint) {
  return typeof mint === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint);
}

async function diligence(mint) {
  if (MODE === 'demo' && demoCache.has(mint)) return demoCache.get(mint);
  const { memo } = await runDiligence({ mint, mode: MODE });
  if (MODE === 'demo') demoCache.set(mint, memo);
  return memo;
}

async function handleApi(req, res, url) {
  const route = url.pathname;

  if (route === '/api/health' && req.method === 'GET') {
    return json(res, 200, {
      ok: true,
      service: 'verity-coingecko-agent',
      version: VERSION,
      agent_version: AGENT_VERSION,
      mode: MODE,
      node: process.version,
      uptime_s: Math.round((Date.now() - STARTED) / 1000),
      coingecko: {
        key_configured: Boolean(KEY),
        provider: KEY ? 'coingecko-pro' : 'coingecko-public + geckoterminal',
        pro_endpoint: 'https://pro-api.coingecko.com/api/v3',
        public_endpoint: 'https://api.coingecko.com/api/v3',
        rate_limit_per_min: 390,
        cache_ttl_s: 300,
        key_redaction: true,
      },
      solana: {
        rpc: MODE === 'demo' ? 'fixture://solana/mainnet' : solanaRpcChain({ primary: process.env.SOLANA_RPC_URL })[0],
        failover_rpcs: MODE === 'demo' ? [] : solanaRpcChain({ primary: process.env.SOLANA_RPC_URL }).slice(1),
        commitment: 'confirmed',
        methods: ['getAccountInfo', 'getTokenSupply', 'getTokenLargestAccounts', 'getLatestBlockhash', 'getSlot'],
      },
      demo_as_of: MODE === 'demo' ? AS_OF : null,
    });
  }

  if (route === '/api/fixtures' && req.method === 'GET') {
    const fixture = loadFixture();
    return json(res, 200, {
      as_of: fixture._meta.as_of,
      notice: fixture._meta.label,
      presets: Object.values(fixture.tokens).map((t) => ({ mint: t.identity.address, name: t.identity.name, symbol: t.identity.symbol })),
    });
  }

  if (route === '/api/diligence' && req.method === 'GET') {
    const mint = url.searchParams.get('mint');
    if (!isValidMint(mint)) return json(res, 400, { ok: false, error: 'mint must be a base58 Solana token address' });
    try {
      const memo = await diligence(mint);
      return json(res, 200, memo);
    } catch (error) {
      return json(res, 502, { ok: false, error: redact(String(error?.message || error), KEY), mint });
    }
  }

  if (route === '/api/scout' && req.method === 'GET') {
    try {
      const scout = await runScout({ mode: MODE });
      return json(res, 200, scout);
    } catch (error) {
      return json(res, 502, { ok: false, error: redact(String(error?.message || error), KEY) });
    }
  }

  if (route === '/api/policy/prepare' && req.method === 'POST') {
    let body;
    try { body = await readJson(req); } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
    try {
      const mint = String(body.mint ?? '');
      if (!isValidMint(mint)) return json(res, 400, { ok: false, error: 'mint must be a base58 Solana token address' });
      const risk = RISK_PROFILES.includes(body.risk_profile) ? body.risk_profile : 'balanced';
      const memo = await diligence(mint);
      const timestamp = MODE === 'demo' ? AS_OF : new Date().toISOString();
      const message = policyMessage({ mint, riskProfile: risk, timestamp, memoSha256: memo.policy.memo_sha256 });
      const response = { ok: true, mode: MODE, mint, risk_profile: risk, timestamp, memoSha256: memo.policy.memo_sha256, message };
      if (body.payer) {
        try {
          const blockhash = MODE === 'demo' ? loadFixture().tokens[mint]?.blockhash : null;
          if (blockhash) response.memo_transaction = buildMemoTransaction({ payer: body.payer, memo: message, recentBlockhash: blockhash });
          else response.memo_transaction = { note: 'Fetch getLatestBlockhash from the connected wallet before building a memo transaction.', program_id: MEMO_PROGRAM_ID };
        } catch (error) {
          response.memo_transaction = { error: String(error.message) };
        }
      }
      return json(res, 200, response);
    } catch (error) {
      return json(res, 400, { ok: false, error: redact(String(error?.message || error), KEY) });
    }
  }

  if (route === '/api/policy/demo-sign' && req.method === 'POST') {
    // Ephemeral demo signer: key exists only for this request, never persisted.
    let body;
    try { body = await readJson(req); } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
    try {
      const mint = String(body.mint ?? '');
      if (!isValidMint(mint)) return json(res, 400, { ok: false, error: 'mint must be a base58 Solana token address' });
      const risk = RISK_PROFILES.includes(body.risk_profile) ? body.risk_profile : 'balanced';
      const memo = await diligence(mint);
      const timestamp = MODE === 'demo' ? AS_OF : new Date().toISOString();
      const message = policyMessage({ mint, riskProfile: risk, timestamp, memoSha256: memo.policy.memo_sha256 });
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const address = base58Encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
      const signature = base58Encode(cryptoSign(null, Buffer.from(message, 'utf8'), privateKey));
      const verify = verifyPolicyReceipt({ address, message, signature });
      const tamperedMessage = message.replace(/[0-9a-f]{64}$/, '0'.repeat(64));
      const tampered = verifyPolicyReceipt({ address, message: tamperedMessage, signature });
      return json(res, 200, {
        ok: true, mode: MODE, ephemeral: true, address, message, signature,
        risk_profile: risk, memoSha256: memo.policy.memo_sha256,
        verified: verify.ok, tamper_rejected: !tampered.ok,
        note: 'Ephemeral Ed25519 key generated in memory for this request only. Never persisted.',
      });
    } catch (error) {
      return json(res, 400, { ok: false, error: redact(String(error?.message || error), KEY) });
    }
  }

  if (route === '/api/policy/verify' && req.method === 'POST') {
    let body;
    try { body = await readJson(req); } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
    let message = body.message;
    if (!message && body.mint && body.timestamp && body.memo_sha256) {
      try {
        message = policyMessage({ mint: body.mint, riskProfile: body.risk_profile || 'balanced', timestamp: body.timestamp, memoSha256: body.memo_sha256 });
      } catch (error) {
        return json(res, 400, { ok: false, error: error.message });
      }
    }
    const result = verifyPolicyReceipt({ address: body.address, message, signature: body.signature });
    const memo = result.parsed ? demoCache.get(result.parsed.mint) : null;
    if (result.ok && memo && memo.policy.memo_sha256 !== result.parsed.memo_sha256) {
      return json(res, 200, { ...result, ok: false, error: 'receipt memo hash does not match the current memo for this mint' });
    }
    return json(res, result.ok ? 200 : 400, { ...result, verified_at: new Date().toISOString(), mode: MODE });
  }

  return json(res, 404, { ok: false, error: 'unknown API route' });
}

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    return res.end('method not allowed');
  }
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const target = path.resolve(PUBLIC, '.' + rel);
  if (!target.startsWith(PUBLIC + path.sep) && target !== PUBLIC) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  fs.stat(target, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'content-type': type,
      'content-length': stat.size,
      'cache-control': target.endsWith('index.html') ? 'no-cache' : 'public, max-age=300',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(target).pipe(res);
  });
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    try {
      if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
      else serveStatic(req, res, url);
    } catch (error) {
      log(`[error] ${req.method} ${url.pathname} -> ${error?.message || error}`);
      if (!res.headersSent) json(res, 500, { ok: false, error: 'internal error' });
      else res.end();
    }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const server = createServer();
  server.listen(PORT, '127.0.0.1', () => {
    log(`verity ${VERSION} listening on http://127.0.0.1:${PORT}  mode=${MODE}  coingecko=${KEY ? 'pro' : 'public+geckoterminal'}  key=${KEY ? 'configured (redacted)' : 'none'}`);
  });
  const shutdown = () => { log('verity shutting down'); server.close(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
