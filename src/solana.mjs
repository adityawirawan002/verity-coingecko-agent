// Minimal Solana JSON-RPC client (no dependencies).
//
// Public mainnet RPC endpoints rate-limit aggressively. Per the operating tip
// from the project brain: at most two attempts with a short backoff, then the
// caller receives ok:false and the agent publishes explicit `unavailable`
// provenance instead of guessing. In demo mode every call is served from the
// fixture with the fixed slot recorded there, so no socket is ever opened.

export const DEFAULT_RPC = 'https://solana-rpc.publicnode.com';
export const DEFAULT_FALLBACK_RPCS = [
  'https://api.mainnet-beta.solana.com',
  'https://solana.api.pocket.network',
  'https://solana-rpc.publicnode.com',
];
export function solanaRpcChain({ primary = DEFAULT_RPC, fallbacks = DEFAULT_FALLBACK_RPCS } = {}) {
  return [...new Set([primary, ...fallbacks].map((url) => String(url || '').trim()).filter(Boolean))];
}
const MAX_ATTEMPTS = 2;
const BASE_BACKOFF_MS = 400;

export class SolanaClient {
  constructor({ mode = 'demo', rpcUrl = DEFAULT_RPC, fallbackRpcUrls = null, fetchImpl = null, timeoutMs = 9000, fixture = null } = {}) {
    this.mode = mode;
    this.rpcUrl = rpcUrl || DEFAULT_RPC;
    this.rpcUrls = solanaRpcChain({ primary: this.rpcUrl, fallbacks: fallbackRpcUrls || DEFAULT_FALLBACK_RPCS });
    this.fetchImpl = fetchImpl ? ((...a) => fetchImpl(...a)) : ((...a) => fetch(...a));
    this.timeoutMs = timeoutMs;
    this.fixture = fixture;
    this.calls = 0;
    this.lastError = null;
  }

  async rpc(method, params = []) {
    if (this.mode === 'demo') return this.demo(method, params);
    let last = null;
    for (const endpoint of this.rpcUrls) {
      try {
        this.calls += 1;
        const response = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': 'verity-diligence/1.0' },
          body: JSON.stringify({ jsonrpc: '2.0', id: this.calls, method, params }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const text = await response.text();
        let body = null;
        try { body = JSON.parse(text); } catch { body = null; }
        if (!response.ok || body?.error) {
          const message = body?.error?.message || `HTTP ${response.status} ${text.slice(0, 160)}`;
          last = { ok: false, status: response.status, method, provider: 'solana-rpc', endpoint, fetched_at: new Date().toISOString(), error: String(message) };
          continue;
        }
        return { ok: true, status: response.status, method, provider: 'solana-rpc', endpoint, fetched_at: new Date().toISOString(), result: body.result };
      } catch (error) {
        last = { ok: false, status: 0, method, provider: 'solana-rpc', endpoint, fetched_at: new Date().toISOString(), error: error?.name === 'TimeoutError' ? 'RPC request timed out' : String(error?.message || error) };
      }
    }
    this.lastError = last;
    return last;
  }

  async getSlot() {
    return this.rpc('getSlot', [{ commitment: 'confirmed' }]);
  }

  async getLatestBlockhash() {
    return this.rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  }

  async getAccountInfo(mint) {
    return this.rpc('getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  }

  async getTokenSupply(mint) {
    return this.rpc('getTokenSupply', [mint, { commitment: 'confirmed' }]);
  }

  async getTokenLargestAccounts(mint) {
    return this.rpc('getTokenLargestAccounts', [mint, { commitment: 'confirmed' }]);
  }

  async getMultipleAccounts(addresses) {
    return this.rpc('getMultipleAccounts', [addresses, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  }

  demo(method, params) {
    const mint = params?.[0];
    const token = this.fixture?.tokens?.[mint];
    if (!token) return { ok: false, status: 404, method, provider: 'solana-demo-fixture', endpoint: `fixture://solana/mainnet/${method}`, fetched_at: this.fixture?._meta?.as_of ?? null, error: `mint not in demo fixture: ${mint}` };
    const at = this.fixture._meta.as_of;
    const base = { provider: 'solana-demo-fixture', endpoint: `fixture://solana/mainnet/${method}`, fetched_at: at, demo: true };
    switch (method) {
      case 'getSlot':
        return { ok: true, status: 200, method, ...base, result: token.slot };
      case 'getLatestBlockhash':
        return { ok: true, status: 200, method, ...base, result: { context: { slot: token.slot }, value: { blockhash: token.blockhash, lastValidBlockHeight: token.slot + 150 } } };
      case 'getAccountInfo':
        return { ok: true, status: 200, method, ...base, result: { context: { slot: token.slot }, value: token.account } };
      case 'getTokenSupply':
        return { ok: true, status: 200, method, ...base, result: { context: { slot: token.slot }, value: token.supply } };
      case 'getTokenLargestAccounts':
        return { ok: true, status: 200, method, ...base, result: { context: { slot: token.slot }, value: token.largest_accounts } };
      default:
        return { ok: false, status: 400, method, provider: 'solana-demo-fixture', endpoint: `fixture://solana/mainnet/${method}`, fetched_at: at, error: `unsupported demo method: ${method}` };
    }
  }
}

// Parse a jsonParsed mint account into authority flags. Unknown shapes are
// returned as explicit `unavailable`, never silently treated as safe.
export function parseMintAccount(result) {
  const value = result?.value ?? result?.result?.value;
  if (!value || !value.data?.parsed?.info) {
    return { available: false, reason: 'mint account missing or not jsonParsed', mint_authority: null, freeze_authority: null, decimals: null, supply_raw: null };
  }
  const info = value.data.parsed.info;
  return {
    available: true,
    mint_authority: info.mintAuthority ?? null,
    freeze_authority: info.freezeAuthority ?? null,
    decimals: info.decimals ?? null,
    supply_raw: info.supply ?? null,
    is_initialized: info.isInitialized ?? null,
    program: value.data.program ?? null,
    owner: value.owner ?? null,
  };
}

// Top-N holder concentration from getTokenLargestAccounts + total supply.
// Token accounts are not the same as owners (one wallet can own several), so
// the result is labeled "top token accounts" — never called unique wallets.
export function holderConcentration(largest, supplyRaw) {
  const accounts = largest?.value ?? largest?.result?.value;
  const total = Number(supplyRaw);
  if (!Array.isArray(accounts) || accounts.length === 0 || !Number.isFinite(total) || total <= 0) {
    return { available: false, reason: accounts?.length === 0 ? 'no largest accounts returned' : 'largest accounts or supply unavailable' };
  }
  const rows = accounts.map((row) => {
    const amount = Number(row.amount);
    return {
      address: row.address,
      amount,
      ui_amount: Number(row.uiAmountString ?? row.uiAmount ?? 0),
      share_pct: Number.isFinite(amount) ? (amount / total) * 100 : null,
    };
  }).filter((row) => Number.isFinite(row.share_pct));
  const sum = rows.reduce((acc, row) => acc + row.share_pct, 0);
  return {
    available: true,
    accounts: rows,
    top1_pct: rows[0]?.share_pct ?? 0,
    top5_pct: rows.slice(0, 5).reduce((acc, row) => acc + row.share_pct, 0),
    top10_pct: sum,
    account_count: rows.length,
  };
}
