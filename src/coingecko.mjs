// CoinGecko + GeckoTerminal data client.
//
// Two providers are supported:
//   * Analyst / Pro:  https://pro-api.coingecko.com/api/v3  (x-cg-pro-api-key)
//   * Public fallback: https://api.coingecko.com/api/v3 + https://api.geckoterminal.com/api/v2
//
// Every response is returned as a Result object, never a thrown network error.
// Keys live only in the request header; every log/error string passes through
// redact() so a key cannot leak into stdout, an API payload, or a test report.

export const PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
export const PUBLIC_BASE = 'https://api.coingecko.com/api/v3';
export const GECKO_TERMINAL_BASE = 'https://api.geckoterminal.com/api/v2';
export const CACHE_TTL_MS = 5 * 60 * 1000;
export const RATE_LIMIT_PER_MIN = 390; // strictly below 400 RPM
const MIN_GAP_MS = 120;
const MAX_ATTEMPTS = 2;

export function redact(text, secret) {
  let out = String(text ?? '');
  if (secret && secret.length >= 6) out = out.split(secret).join('[REDACTED]');
  return out.replace(/(x-cg-(?:pro-)?api-key\s*[:=]\s*)[^\s,;"']+/gi, '$1[REDACTED]')
    .replace(/([?&](?:api_key|x_cg_pro_api_key)=)[^&\s]+/gi, '$1[REDACTED]');
}

export function resolveMode(env = process.env) {
  const mode = String(env.MODE || 'demo').toLowerCase();
  if (mode !== 'demo' && mode !== 'live') throw new Error('MODE must be "demo" or "live"');
  return mode;
}

export function resolveKey(env = process.env) {
  return String(env.COINGECKO_PRO_API_KEY || env.COINGECKO_API_KEY || '').trim();
}

class RateLimiter {
  constructor({ perMinute = RATE_LIMIT_PER_MIN, minGapMs = MIN_GAP_MS } = {}) {
    this.perMinute = perMinute;
    this.minGapMs = minGapMs;
    this.stamps = [];
    this.last = 0;
  }

  async take() {
    const now = Date.now();
    this.stamps = this.stamps.filter((t) => now - t < 60_000);
    if (this.stamps.length >= this.perMinute) {
      const wait = 60_000 - (now - this.stamps[0]) + 10;
      await new Promise((resolve) => setTimeout(resolve, wait));
      return this.take();
    }
    const gap = this.minGapMs - (now - this.last);
    if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
    this.last = Date.now();
    this.stamps.push(this.last);
  }
}

export class CoinGeckoClient {
  constructor({ mode = 'demo', key = '', fetchImpl = null, cacheTtlMs = CACHE_TTL_MS, timeoutMs = 9000, fixture = null } = {}) {
    this.mode = mode;
    this.key = key;
    this.fetchImpl = fetchImpl ? ((...a) => fetchImpl(...a)) : ((...a) => fetch(...a));
    this.cacheTtlMs = cacheTtlMs;
    this.timeoutMs = timeoutMs;
    this.fixture = fixture;
    this.cache = new Map();
    this.limiter = new RateLimiter();
    this.provider = key ? 'coingecko-pro' : 'coingecko-public';
    this.requestCount = 0;
    this.lastError = null;
  }

  get hasKey() {
    return Boolean(this.key);
  }

  baseUrl() {
    return this.key ? PRO_BASE : PUBLIC_BASE;
  }

  redact(text) {
    return redact(text, this.key);
  }

  async fetchJson(url, { headers = {}, label = 'coingecko' } = {}) {
    const cached = this.cache.get(url);
    if (cached && Date.now() - cached.at < this.cacheTtlMs) return { ...cached.result, cached: true };
    let last = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      await this.limiter.take();
      this.requestCount += 1;
      try {
        const response = await this.fetchImpl(url, {
          headers: { accept: 'application/json', 'user-agent': 'verity-diligence/1.0', ...headers },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const text = await response.text();
        if (!response.ok) {
          last = {
            ok: false,
            status: response.status,
            provider: label,
            endpoint: url,
            error: this.redact(`HTTP ${response.status} ${text.slice(0, 240)}`),
          };
          if ((response.status === 429 || response.status >= 500) && attempt < MAX_ATTEMPTS) {
            const retryAfter = Number(response.headers.get('retry-after'));
            await new Promise((resolve) => setTimeout(resolve, Number.isFinite(retryAfter) ? Math.min(2500, retryAfter * 1000) : 900));
            continue;
          }
          break;
        }
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          last = { ok: false, status: 502, provider: label, endpoint: url, error: 'invalid JSON from provider' };
          break;
        }
        const result = { ok: true, status: response.status, provider: label, endpoint: url, data, fetched_at: new Date().toISOString() };
        this.cache.set(url, { at: Date.now(), result });
        return result;
      } catch (error) {
        last = {
          ok: false,
          status: 0,
          provider: label,
          endpoint: url,
          error: this.redact(error?.name === 'TimeoutError' ? 'request timed out' : error?.message || String(error)),
        };
        if (attempt < MAX_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 700));
      }
    }
    this.lastError = last;
    return last;
  }

  // ---- Off-chain market data ------------------------------------------------
  async simpleTokenPrice(mint) {
    if (this.mode === 'demo') return this.demoToken('price', mint);
    const url = `${this.baseUrl()}/simple/token_price/solana?contract_addresses=${encodeURIComponent(mint)}&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_24hr_change=true`;
    const result = await this.fetchJson(url, { headers: this.key ? { 'x-cg-pro-api-key': this.key } : {}, label: this.provider });
    if (!result.ok) return result;
    const row = result.data?.[mint] ?? result.data?.[mint.toLowerCase()];
    if (!row) return { ok: false, status: 404, provider: result.provider, endpoint: url, error: 'token not returned by CoinGecko simple price' };
    return { ...result, data: row };
  }

  async coinDetail(mint) {
    if (this.mode === 'demo') return this.demoToken('coin', mint);
    const url = `${this.baseUrl()}/coins/solana/contract/${encodeURIComponent(mint)}?localization=false&tickers=false&community_data=false&developer_data=false`;
    const result = await this.fetchJson(url, { headers: this.key ? { 'x-cg-pro-api-key': this.key } : {}, label: this.provider });
    if (!result.ok) return result;
    return { ...result, data: result.data };
  }

  // ---- On-chain DEX data (Analyst onchain endpoints, GT fallback) -----------
  async tokenInfo(mint) {
    if (this.mode === 'demo') return this.demoToken('identity', mint);
    if (this.key) {
      const url = `${PRO_BASE}/onchain/networks/solana/tokens/${encodeURIComponent(mint)}`;
      const pro = await this.fetchJson(url, { headers: { 'x-cg-pro-api-key': this.key }, label: 'coingecko-pro-onchain' });
      if (pro.ok) return pro;
    }
    const url = `${GECKO_TERMINAL_BASE}/networks/solana/tokens/${encodeURIComponent(mint)}`;
    return this.fetchJson(url, { label: 'geckoterminal' });
  }

  async pools(mint, { page = 1 } = {}) {
    if (this.mode === 'demo') return this.demoToken('pools', mint);
    if (this.key) {
      const url = `${PRO_BASE}/onchain/networks/solana/tokens/${encodeURIComponent(mint)}/pools?page=${page}`;
      const pro = await this.fetchJson(url, { headers: { 'x-cg-pro-api-key': this.key }, label: 'coingecko-pro-onchain' });
      if (pro.ok) return pro;
    }
    const url = `${GECKO_TERMINAL_BASE}/networks/solana/tokens/${encodeURIComponent(mint)}/pools?page=${page}`;
    return this.fetchJson(url, { label: 'geckoterminal' });
  }

  async ohlcv(poolAddress, { timeframe = 'hour', aggregate = 1, limit = 24 } = {}) {
    if (this.mode === 'demo') return this.demoPool('ohlcv', poolAddress);
    if (this.key) {
      const url = `${PRO_BASE}/onchain/networks/solana/pools/${encodeURIComponent(poolAddress)}/ohlcv/${timeframe}?aggregate=${aggregate}&limit=${limit}`;
      const pro = await this.fetchJson(url, { headers: { 'x-cg-pro-api-key': this.key }, label: 'coingecko-pro-onchain' });
      if (pro.ok) return pro;
    }
    const url = `${GECKO_TERMINAL_BASE}/networks/solana/pools/${encodeURIComponent(poolAddress)}/ohlcv/${timeframe}?aggregate=${aggregate}&limit=${limit}`;
    return this.fetchJson(url, { label: 'geckoterminal' });
  }

  async newPools({ page = 1 } = {}) {
    if (this.mode === 'demo') return this.demoScout();
    if (this.key) {
      const url = `${PRO_BASE}/onchain/networks/solana/new_pools?page=${page}`;
      const pro = await this.fetchJson(url, { headers: { 'x-cg-pro-api-key': this.key }, label: 'coingecko-pro-onchain' });
      if (pro.ok) return pro;
    }
    const url = `${GECKO_TERMINAL_BASE}/networks/solana/new_pools?page=${page}`;
    return this.fetchJson(url, { label: 'geckoterminal' });
  }

  // ---- Demo adapter ---------------------------------------------------------
  demoToken(kind, mint) {
    const token = this.fixture?.tokens?.[mint];
    if (!token) return { ok: false, status: 404, provider: 'coingecko-demo-fixture', endpoint: `fixture://tokens/${mint}`, error: 'mint is not in the demo fixture set' };
    if (!token[kind]) return { ok: false, status: 404, provider: 'coingecko-demo-fixture', endpoint: `fixture://tokens/${mint}/${kind}`, error: `demo fixture lacks ${kind}` };
    return {
      ok: true,
      status: 200,
      provider: 'coingecko-demo-fixture',
      endpoint: `fixture://demo/2026-12-07T00:00:00Z/${kind}/${mint}`,
      data: structuredClone(token[kind]),
      fetched_at: this.fixture._meta.as_of,
      demo: true,
    };
  }

  demoPool(kind, address) {
    const found = Object.entries(this.fixture?.tokens ?? {}).find(([, token]) => token.ohlcv?.pool === address || token.pools?.some((p) => p.address === address));
    if (!found) return { ok: false, status: 404, provider: 'coingecko-demo-fixture', endpoint: `fixture://pools/${address}`, error: 'pool is not in the demo fixture set' };
    const [, token] = found;
    return {
      ok: true,
      status: 200,
      provider: 'coingecko-demo-fixture',
      endpoint: `fixture://demo/2026-12-07T00:00:00Z/ohlcv/${address}`,
      data: structuredClone(token.ohlcv),
      fetched_at: this.fixture._meta.as_of,
      demo: true,
    };
  }

  demoScout() {
    return {
      ok: true,
      status: 200,
      provider: 'coingecko-demo-fixture',
      endpoint: 'fixture://demo/2026-12-07T00:00:00Z/new_pools',
      data: structuredClone(this.fixture?.new_pools ?? []),
      fetched_at: this.fixture._meta.as_of,
      demo: true,
    };
  }
}
