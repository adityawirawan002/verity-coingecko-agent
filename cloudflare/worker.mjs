// Verity Cloudflare Worker handler template.
// The build script prepends the audited Verity modules with their original
// node:crypto imports, plus the frozen fixture and static UI. Deployment uses
// compatibility_flags: ["nodejs_compat"] and compatibility_date 2025-11-01.

const MODE = 'demo';
const WORKER_VERSION = '1.0.0';
const DEFAULT_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const STARTED = Date.now();
const demoCache = new Map();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

function json(status, body, extra = {}) {
  const payload = JSON.stringify(body);
  return new Response(payload, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(new TextEncoder().encode(payload).length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'access-control-allow-origin': '*',
      ...extra,
    },
  });
}

function text(status, body, type, extra = {}) {
  return new Response(body, {
    status,
    headers: {
      'content-type': type,
      'content-length': String(new TextEncoder().encode(body).length),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...extra,
    },
  });
}

function isValidMint(mint) {
  return typeof mint === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint);
}

function resolveWorkerMode(url) {
  const raw = url.searchParams.get('mode');
  return raw === 'live' || raw === 'demo' ? raw : MODE;
}

function workerEnv(mode, env) {
  const key = String((env.COINGECKO_API_KEY || env.COINGECKO_PRO_API_KEY || '')).trim();
  return {
    MODE: mode,
    COINGECKO_API_KEY: key,
    COINGECKO_PRO_API_KEY: key,
    SOLANA_RPC_URL: solanaRpcChain({ primary: env.SOLANA_RPC_URL })[0],
    HTTP_TIMEOUT_MS: String(env.HTTP_TIMEOUT_MS || 9000),
  };
}

function redacted(value, secret) {
  return secret ? String(value).split(secret).join('[REDACTED]') : String(value);
}

async function readJson(request, limit = 16_384) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > limit) throw new Error('request body too large');
  if (!raw.trim()) return {};
  const body = JSON.parse(raw);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('request body must be a JSON object');
  return body;
}

async function diligence(mint, mode, env) {
  const cacheKey = mode + ':' + mint;
  if (mode === 'demo' && demoCache.has(cacheKey)) return demoCache.get(cacheKey);
  const { memo } = await runDiligence({
    mint,
    mode,
    env: workerEnv(mode, env),
    fixture: mode === 'demo' ? loadFixture() : null,
  });
  if (mode === 'demo') demoCache.set(cacheKey, memo);
  return memo;
}

async function handleApi(request, url, env) {
  const route = url.pathname;
  const mode = resolveWorkerMode(url);
  const key = String((env.COINGECKO_API_KEY || env.COINGECKO_PRO_API_KEY || '')).trim();

  if (route === '/api/health' && request.method === 'GET') {
    return json(200, {
      ok: true,
      service: 'verity-coingecko-agent',
      version: WORKER_VERSION,
      agent_version: AGENT_VERSION,
      mode,
      runtime: 'cloudflare-worker',
      compatibility: 'nodejs_compat',
      uptime_s: Math.round((Date.now() - STARTED) / 1000),
      coingecko: {
        key_configured: Boolean(key),
        provider: key ? 'coingecko-pro' : 'coingecko-public + geckoterminal',
        pro_endpoint: 'https://pro-api.coingecko.com/api/v3',
      },
      solana: {
        rpc: mode === 'demo' ? 'fixture://solana/mainnet' : solanaRpcChain({ primary: env.SOLANA_RPC_URL })[0],
        failover_rpcs: mode === 'demo' ? [] : solanaRpcChain({ primary: env.SOLANA_RPC_URL }).slice(1),
        commitment: 'confirmed',
        methods: ['getAccountInfo', 'getTokenSupply', 'getTokenLargestAccounts', 'getLatestBlockhash', 'getSlot'],
      },
      demo_as_of: mode === 'demo' ? AS_OF : null,
    });
  }

  if (route === '/api/fixtures' && request.method === 'GET') {
    const fixture = loadFixture();
    return json(200, {
      as_of: fixture._meta.as_of,
      notice: fixture._meta.label,
      presets: Object.values(fixture.tokens).map((t) => ({
        mint: t.identity.address,
        name: t.identity.name,
        symbol: t.identity.symbol,
      })),
    });
  }

  if (route === '/api/diligence' && request.method === 'GET') {
    const mint = url.searchParams.get('mint') || DEFAULT_MINT;
    if (!isValidMint(mint)) return json(400, { ok: false, error: 'mint must be a base58 Solana token address' });
    try {
      const memo = await diligence(mint, mode, env);
      return json(200, { ...memo, audit_passed: memo.audit?.ok === true });
    } catch (error) {
      return json(502, { ok: false, error: redacted(error?.message || error, key), mint });
    }
  }

  if (route === '/api/scout' && request.method === 'GET') {
    try {
      const scout = await runScout({
        mode,
        env: workerEnv(mode, env),
        fixture: mode === 'demo' ? loadFixture() : null,
      });
      return json(200, scout);
    } catch (error) {
      return json(502, { ok: false, error: redacted(error?.message || error, key) });
    }
  }

  if (route === '/api/policy/prepare' && request.method === 'POST') {
    let body;
    try { body = await readJson(request); } catch (error) { return json(400, { ok: false, error: error.message }); }
    try {
      const mint = String(body.mint ?? DEFAULT_MINT);
      if (!isValidMint(mint)) return json(400, { ok: false, error: 'mint must be a base58 Solana token address' });
      const risk = RISK_PROFILES.includes(body.risk_profile) ? body.risk_profile : 'balanced';
      const memo = await diligence(mint, mode, env);
      const timestamp = mode === 'demo' ? AS_OF : new Date().toISOString();
      const message = policyMessage({ mint, riskProfile: risk, timestamp, memoSha256: memo.policy.memo_sha256 });
      const response = { ok: true, mode, mint, risk_profile: risk, timestamp, memoSha256: memo.policy.memo_sha256, message };
      if (body.payer) {
        const blockhash = mode === 'demo' ? loadFixture().tokens[mint]?.blockhash : null;
        if (blockhash) response.memo_transaction = buildMemoTransaction({ payer: body.payer, memo: message, recentBlockhash: blockhash });
        else response.memo_transaction = { note: 'Fetch getLatestBlockhash from the connected wallet before building a memo transaction.', program_id: MEMO_PROGRAM_ID };
      }
      return json(200, response);
    } catch (error) {
      return json(400, { ok: false, error: redacted(error?.message || error, key) });
    }
  }

  if (route === '/api/policy/demo-sign' && request.method === 'POST') {
    let body;
    try { body = await readJson(request); } catch (error) { return json(400, { ok: false, error: error.message }); }
    try {
      const mint = String(body.mint ?? DEFAULT_MINT);
      if (!isValidMint(mint)) return json(400, { ok: false, error: 'mint must be a base58 Solana token address' });
      const risk = RISK_PROFILES.includes(body.risk_profile) ? body.risk_profile : 'balanced';
      const memo = await diligence(mint, mode, env);
      const timestamp = mode === 'demo' ? AS_OF : new Date().toISOString();
      const message = policyMessage({ mint, riskProfile: risk, timestamp, memoSha256: memo.policy.memo_sha256 });
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const address = base58Encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
      const signature = base58Encode(cryptoSign(null, Buffer.from(message, 'utf8'), privateKey));
      const verify = verifyPolicyReceipt({ address, message, signature });
      const tamperedMessage = message.replace(/[0-9a-f]{64}$/, '0'.repeat(64));
      const tampered = verifyPolicyReceipt({ address, message: tamperedMessage, signature });
      return json(200, {
        ok: true,
        mode,
        ephemeral: true,
        address,
        message,
        signature,
        risk_profile: risk,
        memoSha256: memo.policy.memo_sha256,
        verified: verify.ok,
        tamper_rejected: !tampered.ok,
        note: 'Ephemeral Ed25519 key generated in memory for this request only. Never persisted.',
      });
    } catch (error) {
      return json(400, { ok: false, error: redacted(error?.message || error, key) });
    }
  }

  if (route === '/api/policy/verify' && request.method === 'POST') {
    let body;
    try { body = await readJson(request); } catch (error) { return json(400, { ok: false, error: error.message }); }
    let message = body.message;
    if (!message && body.mint && body.timestamp && body.memo_sha256) {
      try {
        message = policyMessage({ mint: body.mint, riskProfile: body.risk_profile || 'balanced', timestamp: body.timestamp, memoSha256: body.memo_sha256 });
      } catch (error) { return json(400, { ok: false, error: error.message }); }
    }
    const result = verifyPolicyReceipt({ address: body.address, message, signature: body.signature });
    const parsed = result.parsed;
    const memo = parsed && mode === 'demo' ? demoCache.get('demo:' + parsed.mint) : null;
    if (result.ok && memo && memo.policy.memo_sha256 !== parsed.memo_sha256) {
      return json(200, { ...result, ok: false, error: 'receipt memo hash does not match the current memo for this mint' });
    }
    return json(result.ok ? 200 : 400, { ...result, verified_at: new Date().toISOString(), mode });
  }

  return json(404, { ok: false, error: 'unknown API route' });
}

function serveStatic(url, request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return text(405, 'method not allowed', 'text/plain; charset=utf-8', { allow: 'GET, HEAD' });
  }
  let path = decodeURIComponent(url.pathname);
  if (path === '/' || path === '') path = '/index.html';

  if (path === '/demo' || path === '/demo/') {
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Verity — 2m17s Demo Walkthrough (CoinGecko x Solana)</title>
<style>
  body { margin:0; background:#141311; color:#f4efe6; font-family: ui-serif, Georgia, serif; display:flex; flex-direction:column; align-items:center; padding:28px 18px; }
  .wrap { max-width: 1120px; width: 100%; }
  header { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:baseline; gap:12px; margin-bottom:18px; border-bottom:1px solid #332f2a; padding-bottom:12px; }
  h1 { margin:0; font-size:24px; font-weight:600; }
  h1 em { color:#d46b47; font-style:italic; }
  .links { font-family: ui-monospace, monospace; font-size:13px; display:flex; gap:14px; flex-wrap:wrap; }
  a { color:#a8d5ba; text-decoration:none; }
  a:hover { text-decoration:underline; }
  video { width:100%; aspect-ratio:16/9; background:#000; border:1px solid #332f2a; border-radius:6px; box-shadow:0 14px 40px rgba(0,0,0,.45); }
  .meta { margin-top:14px; font-family: ui-monospace, monospace; font-size:12px; color:#b8b0a3; display:flex; justify-content:space-between; flex-wrap:wrap; gap:10px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>Verity — <em>Every number has a paper trail.</em> (2m17s Walkthrough)</h1>
    <div class="links">
      <a href="/">Interactive Demo</a>
      <a href="/?mode=live">Live CoinGecko Pro Mode</a>
      <a href="https://github.com/adityawirawan002/verity-coingecko-agent" target="_blank" rel="noopener">GitHub Repo</a>
      <a href="https://github.com/adityawirawan002/verity-coingecko-agent/releases/download/v1.0.0/verity-demo.webm" download>Download WebM (6.7 MB)</a>
    </div>
  </header>
  <video controls autoplay muted playsinline preload="metadata">
    <source src="https://github.com/adityawirawan002/verity-coingecko-agent/releases/download/v1.0.0/verity-demo.webm" type="video/webm" />
    Your browser cannot play WebM inline. <a href="https://github.com/adityawirawan002/verity-coingecko-agent/releases/download/v1.0.0/verity-demo.webm">Download the video here</a>.
  </video>
  <div class="meta">
    <span>Data powered by CoinGecko · Solana Mainnet RPC · Ed25519 Policy Receipts</span>
    <span>1280×720 · 137.5s · Deterministic + Live Analyst Pro</span>
  </div>
</div>
</body>
</html>`;
    return text(200, html, 'text/html; charset=utf-8', {
      'cache-control': 'public, max-age=300',
    });
  }

  let body = STATIC_FILES[path];
  if (body === undefined) return text(404, 'not found', 'text/plain; charset=utf-8');
  if (path === '/app.js' && resolveWorkerMode(url) === 'live') {
    body = "const __verityMode='live';\n" + body.replace(
      'await fetch(path, {',
      "await fetch(path + (path.includes('?') ? '&' : '?') + 'mode=live', {"
    );
  }
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase();
  return text(200, body, MIME[ext] || 'application/octet-stream', {
    'cache-control': path === '/index.html' ? 'no-cache' : 'public, max-age=300',
    'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/api/')) return await handleApi(request, url, env);
      return serveStatic(url, request);
    } catch (error) {
      const key = String((env.COINGECKO_API_KEY || env.COINGECKO_PRO_API_KEY || '')).trim();
      return json(500, { ok: false, error: redacted(error?.message || error, key) });
    }
  },
};
