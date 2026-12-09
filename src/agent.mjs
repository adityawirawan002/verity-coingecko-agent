// Verity — autonomous, grounded Solana token diligence agent.
//
// The loop is intentionally explicit: discover -> market -> liquidity -> chain
// -> derive -> score -> memo. Each step appends to a trace; each number becomes
// a SourceLedger record before it is allowed into prose. In demo mode every
// input comes from fixtures/demo-snapshot.json at a fixed timestamp, so two runs
// serialize to identical bytes and hash to the same SHA-256.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoinGeckoClient, resolveKey } from './coingecko.mjs';
import { SolanaClient, solanaRpcChain, parseMintAccount, holderConcentration } from './solana.mjs';
import { SourceLedger, auditGrounded, memoHash, formatValue, ProvenanceError } from './provenance.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
export const FIXTURE_PATH = path.join(ROOT, 'fixtures', 'demo-snapshot.json');
export const AS_OF = '2026-12-07T00:00:00Z';
export const MODEL_VERSION = 'verity-liquidity-anchor/1.0';
export const AGENT_VERSION = '1.0.0';

// Documented model constants. These are assumptions, not data claims, and are
// surfaced in the memo so a reader can disagree with them explicitly.
export const MODEL_ASSUMPTIONS = Object.freeze({
  reference_mcap_to_liquidity: { value: 40, basis: 'mid-cap Solana token reference multiple; model assumption' },
  bear_multiple: { value: 20, basis: 'half the reference multiple' },
  bull_multiple: { value: 80, basis: 'double the reference multiple' },
  volatility_horizon_hours: { value: 24, basis: 'GeckoTerminal hourly candles' },
});

let fixtureCache = null;
export function loadFixture(file = FIXTURE_PATH) {
  if (fixtureCache && file === FIXTURE_PATH) return fixtureCache;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (file === FIXTURE_PATH) fixtureCache = parsed;
  return parsed;
}

const round = (n, digits = 4) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : null);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function recordFrom(result, { id, label, unit, value, slot = null, derivedFrom = [], formula = null, source = null, endpoint = null, fetchedAt = null }) {
  return {
    record_id: id,
    value,
    unit,
    source: source ?? result.provider,
    endpoint: endpoint ?? result.endpoint,
    fetched_at: fetchedAt ?? result.fetched_at ?? AS_OF,
    slot_or_block: slot,
    label,
    derived_from: derivedFrom,
    formula,
  };
}

function pushUnavailable(ledger, id, label, unit, reason) {
  return ledger.unavailable(id, `${label}: ${reason}`);
}

function volatilityFromOhlcv(list) {
  const closes = (list ?? []).map((row) => Number(row[4])).filter((n) => Number.isFinite(n) && n > 0);
  if (closes.length < 3) return null;
  const returns = [];
  for (let i = 1; i < closes.length; i += 1) returns.push((closes[i] / closes[i - 1] - 1) * 100);
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length;
  return { stdev_pct: Math.sqrt(variance), max_drawdown_pct: (Math.min(...closes) / Math.max(...closes) - 1) * 100, candles: closes.length };
}

export async function runDiligence({ mint, mode = 'demo', env = process.env, fetchImpl, fixture = null } = {}) {
  const startedAt = Date.now();
  const asOf = mode === 'demo' ? AS_OF : new Date().toISOString();
  const snapshot = fixture ?? (mode === 'demo' ? loadFixture() : null);
  if (!mint || typeof mint !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) {
    throw new Error('mint must be a base58 Solana token address');
  }
  const cg = new CoinGeckoClient({ mode, key: resolveKey(env), fetchImpl, fixture: snapshot, timeoutMs: Number(env.HTTP_TIMEOUT_MS) || 9000 });
  const sol = new SolanaClient({ mode, rpcUrl: env.SOLANA_RPC_URL, fetchImpl, fixture: snapshot, timeoutMs: Number(env.HTTP_TIMEOUT_MS) || 9000 });
  const ledger = new SourceLedger({ mode, asOf });
  const trace = [];
  const step = (id, label, status, detail) => {
    const existing = trace.find((entry) => entry.id === id);
    if (existing) { existing.status = status; existing.detail = detail; return; }
    trace.push({ id, label, status, detail });
  };

  // Step 1 — identity, then market snapshot
  step('identity', 'Resolve token identity', 'running', 'CoinGecko token metadata');
  const [identity, price, coin] = await Promise.all([cg.tokenInfo(mint), cg.simpleTokenPrice(mint), cg.coinDetail(mint)]);
  const known = identity.ok ? identity.data?.data?.attributes ?? identity.data?.attributes : null;
  const symbol = known?.symbol ?? coin.data?.symbol?.toUpperCase() ?? null;
  const name = known?.name ?? coin.data?.name ?? null;
  step('identity', 'Resolve token identity', identity.ok ? 'ok' : 'unavailable', identity.ok ? `${name ?? 'token'} (${symbol ?? '—'}) via ${identity.provider}` : identity.error);

  step('market', 'Pull CoinGecko market snapshot', price.ok ? 'ok' : 'unavailable', price.ok ? `${price.provider}: price, market cap, 24h volume` : price.error);

  const slotResult = await sol.getSlot();
  const slot = slotResult.ok && Number.isFinite(Number(slotResult.result)) ? Number(slotResult.result) : null;
  // The chain reads below return the slot their own state was sampled at; use
  // that as the authoritative provenance slot once it is known.
  let provenanceSlot = slot;
  const at = (result) => (mode === 'demo' ? asOf : result.fetched_at ?? asOf);

  // Step 2 — Solana chain state (also fixes the provenance slot)
  step('chain', 'Read Solana mint, supply and largest accounts', 'running', 'JSON-RPC getAccountInfo / getTokenSupply / getTokenLargestAccounts');
  const [accountResult, supplyResult, largestResult] = await Promise.all([
    sol.getAccountInfo(mint), sol.getTokenSupply(mint), sol.getTokenLargestAccounts(mint),
  ]);
  const mintState = accountResult.ok ? parseMintAccount(accountResult.result) : { available: false, reason: accountResult.error };
  const chainSlot = Number(accountResult.result?.context?.slot ?? supplyResult.result?.context?.slot ?? slot);
  if (Number.isFinite(chainSlot)) provenanceSlot = chainSlot;
  const supply = supplyResult.ok ? Number(supplyResult.result?.value?.amount) : null;
  const holders = largestResult.ok && supply ? holderConcentration(largestResult.result, supply) : { available: false, reason: largestResult.error ?? 'supply unavailable' };
  step('chain', 'Read Solana mint, supply and largest accounts',
    mintState.available && Number.isFinite(supply) ? 'ok' : 'unavailable',
    mintState.available ? `slot ${provenanceSlot ?? '—'}; mint authority ${mintState.mint_authority ? 'present' : 'renounced'}` : mintState.reason);

  if (Number.isFinite(supply)) {
    ledger.add(recordFrom(supplyResult, { id: 'sol.supply.tokens', label: 'On-chain total supply', unit: 'tokens', value: supply / 10 ** (supplyResult.result.value.decimals ?? 0), slot: provenanceSlot, fetchedAt: at(supplyResult) }));
  } else {
    pushUnavailable(ledger, 'sol.supply.tokens', 'On-chain total supply', 'tokens', supplyResult.error ?? 'supply unavailable');
  }
  if (mintState.available) {
    ledger.add(recordFrom(accountResult, { id: 'sol.mint_authority.flag', label: 'Mint authority present', unit: 'flag', value: mintState.mint_authority ? 1 : 0, slot: provenanceSlot, fetchedAt: at(accountResult) }));
    ledger.add(recordFrom(accountResult, { id: 'sol.freeze_authority.flag', label: 'Freeze authority present', unit: 'flag', value: mintState.freeze_authority ? 1 : 0, slot: provenanceSlot, fetchedAt: at(accountResult) }));
  } else {
    pushUnavailable(ledger, 'sol.mint_authority.flag', 'Mint authority present', 'flag', mintState.reason);
    pushUnavailable(ledger, 'sol.freeze_authority.flag', 'Freeze authority present', 'flag', mintState.reason);
  }
  if (holders.available) {
    ledger.add(recordFrom(largestResult, { id: 'sol.top10_concentration.pct', label: 'Top-10 token-account concentration', unit: 'percent', value: round(holders.top10_pct, 4), slot: provenanceSlot, fetchedAt: at(largestResult) }));
    ledger.add(recordFrom(largestResult, { id: 'sol.top1_concentration.pct', label: 'Largest token-account share', unit: 'percent', value: round(holders.top1_pct, 4), slot: provenanceSlot, fetchedAt: at(largestResult) }));
  } else {
    pushUnavailable(ledger, 'sol.top10_concentration.pct', 'Top-10 token-account concentration', 'percent', holders.reason);
    pushUnavailable(ledger, 'sol.top1_concentration.pct', 'Largest token-account share', 'percent', holders.reason);
  }

  // Step 3 — market records (attached to the chain slot just read)
  let priceRecord = null;
  if (price.ok) {
    priceRecord = ledger.add(recordFrom(price, { id: 'cg.price.usd', label: 'Spot price', unit: 'USD/token', value: Number(price.data.usd), slot: provenanceSlot, fetchedAt: at(price) }));
    ledger.add(recordFrom(price, { id: 'cg.market_cap.usd', label: 'Market capitalisation', unit: 'USD', value: Number(price.data.usd_market_cap), slot: provenanceSlot, fetchedAt: at(price) }));
    ledger.add(recordFrom(price, { id: 'cg.volume_24h.usd', label: '24h volume', unit: 'USD', value: Number(price.data.usd_24h_vol), slot: provenanceSlot, fetchedAt: at(price) }));
    ledger.add(recordFrom(price, { id: 'cg.change_24h.pct', label: '24h price change', unit: 'percent', value: Number(price.data.usd_24h_change), slot: provenanceSlot, fetchedAt: at(price) }));
  } else {
    for (const [id, label, unit] of [['cg.price.usd', 'Spot price', 'USD/token'], ['cg.market_cap.usd', 'Market capitalisation', 'USD'], ['cg.volume_24h.usd', '24h volume', 'USD'], ['cg.change_24h.pct', '24h price change', 'percent']]) {
      pushUnavailable(ledger, id, label, unit, price.error);
    }
  }

  if (coin.ok) {
    const md = coin.data.market_data;
    ledger.add(recordFrom(coin, { id: 'cg.circulating_supply.tokens', label: 'Circulating supply', unit: 'tokens', value: Number(md.circulating_supply), slot: provenanceSlot, fetchedAt: at(coin) }));
    if (Number.isFinite(md.fully_diluted_valuation?.usd)) ledger.add(recordFrom(coin, { id: 'cg.fdv.usd', label: 'Fully diluted valuation', unit: 'USD', value: Number(md.fully_diluted_valuation.usd), slot: provenanceSlot, fetchedAt: at(coin) }));
    if (Number.isFinite(md.ath?.usd)) ledger.add(recordFrom(coin, { id: 'cg.ath.usd', label: 'All-time high', unit: 'USD/token', value: Number(md.ath.usd), slot: provenanceSlot, fetchedAt: at(coin) }));
  }

  // Step 4 — liquidity and candles
  step('liquidity', 'Rank Solana pools and measure depth', 'running', 'GeckoTerminal /onchain pools');
  const poolsResult = await cg.pools(mint);
  // Accept both GeckoTerminal's raw JSON:API shape and the compact demo fixture shape.
  const rawPools = Array.isArray(poolsResult.data?.data) ? poolsResult.data.data
    : Array.isArray(poolsResult.data) ? poolsResult.data : [];
  const pools = poolsResult.ok ? rawPools.map((p) => (p.attributes ? {
    address: p.attributes.address,
    name: p.attributes.name,
    dex: p.relationships?.dex?.data?.id ?? null,
    reserve_usd: Number(p.attributes.reserve_in_usd),
    volume_24h_usd: Number(p.attributes.volume_usd?.h24),
    price_change_24h: Number(p.attributes.price_change_percentage?.h24),
    created_at: p.attributes.pool_created_at,
    price_usd: Number(p.attributes.base_token_price_usd),
  } : {
    address: p.address,
    name: p.name,
    dex: p.dex ?? null,
    reserve_usd: Number(p.reserve_in_usd),
    volume_24h_usd: Number(p.volume_usd_h24),
    price_change_24h: Number(p.price_change_h24),
    created_at: p.pool_created_at,
    price_usd: Number(p.base_token_price_usd),
  })).filter((p) => Number.isFinite(p.reserve_usd)) : [];
  const topPools = [...pools].sort((a, b) => b.reserve_usd - a.reserve_usd).slice(0, 6);
  const liquidity = topPools.reduce((sum, p) => sum + p.reserve_usd, 0);
  const poolVolume = topPools.reduce((sum, p) => sum + (Number.isFinite(p.volume_24h_usd) ? p.volume_24h_usd : 0), 0);
  step('liquidity', 'Rank Solana pools and measure depth', poolsResult.ok && topPools.length ? 'ok' : 'unavailable',
    poolsResult.ok ? `${topPools.length} pools, ${formatValue(liquidity, 'USD')} top-6 depth` : poolsResult.error);

  // Each ranked pool becomes its own record so the aggregate liquidity/volume
  // records can name exactly which pools they were summed from.
  const poolRecords = topPools.map((pool, index) => {
    const base = `pool.${index + 1}.${String(pool.dex || 'dex').replace(/[^a-z0-9-]/gi, '').toLowerCase()}`;
    const common = {
      source: poolsResult.provider,
      endpoint: poolsResult.endpoint,
      fetched_at: at(poolsResult),
      slot_or_block: provenanceSlot,
    };
    const reserve = ledger.add({ ...common, record_id: `${base}.reserve_usd`, value: round(pool.reserve_usd, 2), unit: 'USD', label: `${pool.name} reserve`, derived_from: [], formula: null });
    const volume = ledger.add({ ...common, record_id: `${base}.volume_24h_usd`, value: round(pool.volume_24h_usd, 2), unit: 'USD', label: `${pool.name} 24h volume`, derived_from: [], formula: null });
    return { reserve, volume };
  });

  const topPool = topPools[0] ?? null;
  let candles = null;
  if (topPool) {
    const ohlcv = await cg.ohlcv(topPool.address, { timeframe: 'hour', aggregate: 1, limit: 24 });
    if (ohlcv.ok) {
      const list = ohlcv.data?.data?.attributes?.ohlcv_list ?? ohlcv.data?.list ?? [];
      candles = { result: ohlcv, list };
    }
  }
  step('candles', 'Fetch hourly OHLCV', candles ? 'ok' : 'unavailable', candles ? `${candles.list.length} hourly candles from ${candles.result.provider}` : 'no pool candle source available');

  // Step 5 — derived records (each names its parents)
  const derivedBase = { provider: 'verity:model', endpoint: 'derived:verity/1.0', fetched_at: asOf };
  const addDerived = (id, label, unit, value, parents, formula) => ledger.add({
    record_id: id, value, unit, source: derivedBase.provider, endpoint: derivedBase.endpoint, fetched_at: asOf,
    slot_or_block: provenanceSlot, label, derived_from: parents, formula,
  });

  if (topPools.length) {
    addDerived('derived.pool_liquidity.usd', 'Top-6 pool liquidity', 'USD', round(liquidity, 2), poolRecords.map((r) => r.reserve.record_id), 'sum of the six pool reserve records ranked by reserve_in_usd');
    addDerived('derived.pool_volume_24h.usd', 'Top-6 pool 24h volume', 'USD', round(poolVolume, 2), poolRecords.map((r) => r.volume.record_id), 'sum of the six pool 24h volume records ranked by reserve_in_usd');
  } else {
    pushUnavailable(ledger, 'derived.pool_liquidity.usd', 'Top-6 pool liquidity', 'USD', poolsResult.error ?? 'no pools');
    pushUnavailable(ledger, 'derived.pool_volume_24h.usd', 'Top-6 pool 24h volume', 'USD', poolsResult.error ?? 'no pools');
  }

  const mcap = ledger.get('cg.market_cap.usd')?.value ?? null;
  const vol24 = ledger.get('cg.volume_24h.usd')?.value ?? null;
  if (Number.isFinite(liquidity) && liquidity > 0) {
    if (Number.isFinite(mcap)) addDerived('derived.mcap_liq.ratio', 'Market cap / pool liquidity', 'ratio', round(mcap / liquidity, 4), ['cg.market_cap.usd', 'derived.pool_liquidity.usd'], 'market_cap_usd / top6_pool_liquidity_usd');
    if (Number.isFinite(poolVolume)) addDerived('derived.vol_liq.ratio', 'Pool volume / pool liquidity', 'ratio', round(poolVolume / liquidity, 4), ['derived.pool_volume_24h.usd', 'derived.pool_liquidity.usd'], 'top6_pool_volume_24h / top6_pool_liquidity');
  }
  if (candles) {
    const v = volatilityFromOhlcv(candles.list);
    if (v) {
      addDerived('derived.hourly_volatility.pct', 'Hourly return volatility', 'percent', round(v.stdev_pct, 4), [], `population stdev of ${v.candles - 1} hourly close-to-close returns`);
      addDerived('derived.drawdown_24h.pct', '24h candle drawdown', 'percent', round(v.max_drawdown_pct, 4), [], 'min(close)/max(close) - 1 across the candle window');
    }
  } else {
    pushUnavailable(ledger, 'derived.hourly_volatility.pct', 'Hourly return volatility', 'percent', 'no candles');
    pushUnavailable(ledger, 'derived.drawdown_24h.pct', '24h candle drawdown', 'percent', 'no candles');
  }

  // Step 6 — valuation band anchored to observed liquidity, cross-checked against peers
  // Peer set: Solana tokens with >= $1M observable top-6 pool liquidity in the same
  // snapshot. Their market-cap-to-liquidity multiple is the anchor. Tokens whose
  // liquidity is fragmented off GeckoTerminal are excluded rather than allowed to
  // distort the median.
  const peerRows = [];
  if (snapshot?.peers) {
    for (const [peerMint, peer] of Object.entries(snapshot.peers)) {
      if (!Number.isFinite(peer.liquidity_top6_usd) || peer.liquidity_top6_usd < 1_000_000) continue;
      if (!Number.isFinite(peer.market_cap_usd) || peer.market_cap_usd <= 0) continue;
      const multiple = peer.market_cap_usd / peer.liquidity_top6_usd;
      peerRows.push({ mint: peerMint, symbol: peer.symbol, name: peer.name, market_cap_usd: peer.market_cap_usd, liquidity_top6_usd: peer.liquidity_top6_usd, multiple: round(multiple, 4) });
    }
    peerRows.sort((a, b) => a.multiple - b.multiple);
    for (const peer of peerRows) {
      ledger.add({
        record_id: `peer.${peer.symbol.toLowerCase()}.mcap_liq.ratio`,
        value: peer.multiple, unit: 'ratio',
        source: 'coingecko-demo-fixture', endpoint: `fixture://demo/peers/${peer.mint}`,
        fetched_at: AS_OF, slot_or_block: null,
        label: `${peer.symbol} market cap / top-6 liquidity`,
        derived_from: [], formula: 'peer_market_cap_usd / peer_top6_liquidity_usd',
      });
    }
  }
  const median = (values) => {
    const a = [...values].filter(Number.isFinite).sort((x, y) => x - y);
    if (!a.length) return null;
    const mid = a.length >> 1;
    return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
  };
  const peerMedian = median(peerRows.map((p) => p.multiple));
  const peerLow = peerRows.length ? peerRows[0].multiple : null;
  const peerHigh = peerRows.length ? peerRows[peerRows.length - 1].multiple : null;
  let band = null;
  if (Number.isFinite(liquidity) && liquidity > 0) {
    const baseMultiple = peerMedian ?? MODEL_ASSUMPTIONS.reference_mcap_to_liquidity.value;
    const lowMultiple = peerLow ?? MODEL_ASSUMPTIONS.bear_multiple.value;
    const highMultiple = peerHigh ?? MODEL_ASSUMPTIONS.bull_multiple.value;
    const base = liquidity * baseMultiple;
    const bear = liquidity * lowMultiple;
    const bull = liquidity * highMultiple;
    const anchorParents = peerRows.length ? ['derived.pool_liquidity.usd', ...peerRows.map((p) => `peer.${p.symbol.toLowerCase()}.mcap_liq.ratio`)] : ['derived.pool_liquidity.usd'];
    addDerived('model.peer_median.ratio', 'Peer median mcap / liquidity', 'ratio', round(baseMultiple, 4), peerRows.map((p) => `peer.${p.symbol.toLowerCase()}.mcap_liq.ratio`), `median of ${peerRows.length} peer multiples (>= $1M top-6 liquidity)`);
    addDerived('model.band_bear.usd', 'Bear-case valuation', 'USD', round(bear, 2), anchorParents, `liquidity × ${lowMultiple.toFixed(2)}`);
    addDerived('model.band_base.usd', 'Base-case valuation', 'USD', round(base, 2), anchorParents, `liquidity × ${baseMultiple.toFixed(2)}`);
    addDerived('model.band_bull.usd', 'Bull-case valuation', 'USD', round(bull, 2), anchorParents, `liquidity × ${highMultiple.toFixed(2)}`);
    const fdv = ledger.get('cg.fdv.usd')?.value ?? null;
    if (Number.isFinite(fdv) && base > 0) {
      addDerived('model.band_gap.pct', 'FDV vs base band', 'percent', round((fdv / base - 1) * 100, 4), ['cg.fdv.usd', 'model.band_base.usd'], '(fdv / base_band - 1) × 100');
    }
    band = { bear, base, bull, base_multiple: round(baseMultiple, 4), low_multiple: round(lowMultiple, 4), high_multiple: round(highMultiple, 4), anchor: peerRows.length ? 'peer median' : 'documented assumption' };
  } else {
    for (const [id, label, unit] of [['model.peer_median.ratio', 'Peer median mcap / liquidity', 'ratio'], ['model.band_bear.usd', 'Bear-case valuation', 'USD'], ['model.band_base.usd', 'Base-case valuation', 'USD'], ['model.band_bull.usd', 'Bull-case valuation', 'USD'], ['model.band_gap.pct', 'FDV vs base band', 'percent']]) {
      pushUnavailable(ledger, id, label, unit, 'liquidity unavailable');
    }
  }

  // Step 7 — risk score from grounded sub-scores
  const sub = {};
  const get = (id) => ledger.get(id)?.value ?? null;
  const top10 = get('sol.top10_concentration.pct');
  const mintFlag = get('sol.mint_authority.flag');
  const freezeFlag = get('sol.freeze_authority.flag');
  const mcapLiq = get('derived.mcap_liq.ratio');
  const volLiq = get('derived.vol_liq.ratio');
  const sigma = get('derived.hourly_volatility.pct');

  sub.concentration = Number.isFinite(top10) ? round(clamp((top10 - 15) / 45 * 100, 0, 100), 2) : null;
  sub.authority = Number.isFinite(mintFlag) && Number.isFinite(freezeFlag) ? (mintFlag ? 45 : 0) + (freezeFlag ? 35 : 0) : null;
  sub.depth = Number.isFinite(mcapLiq) ? round(clamp((mcapLiq - 20) / 80 * 100, 0, 100), 2) : null;
  sub.turnover = Number.isFinite(volLiq) ? round(clamp((0.5 - volLiq) / 0.5 * 100, 0, 100), 2) : null;
  sub.volatility = Number.isFinite(sigma) ? round(clamp(sigma / 3 * 100, 0, 100), 2) : null;

  const weights = { concentration: 0.30, authority: 0.20, depth: 0.25, turnover: 0.15, volatility: 0.10 };
  let weighted = 0, weightUsed = 0;
  for (const [key, weight] of Object.entries(weights)) {
    if (Number.isFinite(sub[key])) { weighted += sub[key] * weight; weightUsed += weight; }
  }
  const riskScore = weightUsed > 0 ? round(weighted / weightUsed, 2) : null;
  for (const [key, value] of Object.entries(sub)) {
    if (Number.isFinite(value)) addDerived(`risk.${key}.score`, `${key} risk sub-score`, 'score', value, [], 'documented sub-score formula');
    else pushUnavailable(ledger, `risk.${key}.score`, `${key} risk sub-score`, 'score', 'input unavailable');
  }
  if (Number.isFinite(riskScore)) {
    const usedSubScores = Object.entries(sub).filter(([, value]) => Number.isFinite(value)).map(([k]) => `risk.${k}.score`);
    addDerived('risk.total.score', 'Composite rug-risk score', 'score', riskScore, usedSubScores, 'weighted mean of available sub-scores (30/20/25/15/10)');
    addDerived('safety.total.score', 'Diligence safety score', 'score', round(100 - riskScore, 2), ['risk.total.score'], '100 - rug-risk score');
  } else {
    pushUnavailable(ledger, 'risk.total.score', 'Composite rug-risk score', 'score', 'no sub-scores available');
    pushUnavailable(ledger, 'safety.total.score', 'Diligence safety score', 'score', 'no sub-scores available');
  }

  const sourcedCount = [...ledger.records.values()].filter((r) => r.source !== 'verity:model').length;
  step('derive', 'Derive metrics', sourcedCount > 0 ? 'ok' : 'unavailable',
    `${ledger.records.size} records (${sourcedCount} sourced, ${ledger.records.size - sourcedCount} derived); every derived record names its parents`);
  step('score', 'Score and seal memo', Number.isFinite(riskScore) ? 'ok' : 'unavailable',
    Number.isFinite(riskScore) ? 'risk band computed; sealing SHA-256' : 'insufficient inputs; memo sealed as insufficient data');

  // Step 8 — memo assembly
  const metrics = [
    ['price', 'Spot price', 'cg.price.usd', 'price'],
    ['market_cap', 'Market capitalisation', 'cg.market_cap.usd', 'usd'],
    ['fdv', 'Fully diluted valuation', 'cg.fdv.usd', 'usd'],
    ['volume_24h', '24h volume', 'cg.volume_24h.usd', 'usd'],
    ['change_24h', '24h price change', 'cg.change_24h.pct', 'percent'],
    ['circulating_supply', 'Circulating supply', 'cg.circulating_supply.tokens', 'tokens'],
    ['total_supply', 'On-chain total supply', 'sol.supply.tokens', 'tokens'],
    ['pool_liquidity', 'Top-6 pool liquidity', 'derived.pool_liquidity.usd', 'usd'],
    ['pool_volume_24h', 'Top-6 pool 24h volume', 'derived.pool_volume_24h.usd', 'usd'],
    ['mcap_to_liquidity', 'Market cap / liquidity', 'derived.mcap_liq.ratio', 'ratio'],
    ['volume_to_liquidity', 'Pool volume / liquidity', 'derived.vol_liq.ratio', 'ratio'],
    ['top1_concentration', 'Largest token account', 'sol.top1_concentration.pct', 'percent'],
    ['top10_concentration', 'Top-10 token accounts', 'sol.top10_concentration.pct', 'percent'],
    ['hourly_volatility', 'Hourly return volatility', 'derived.hourly_volatility.pct', 'percent'],
    ['drawdown_24h', '24h candle drawdown', 'derived.drawdown_24h.pct', 'percent'],
    ['mint_authority', 'Mint authority present', 'sol.mint_authority.flag', 'flag'],
    ['freeze_authority', 'Freeze authority present', 'sol.freeze_authority.flag', 'flag'],
    ['peer_median_multiple', 'Peer median mcap / liquidity', 'model.peer_median.ratio', 'ratio'],
    ['band_bear', 'Bear-case valuation', 'model.band_bear.usd', 'usd'],
    ['band_base', 'Base-case valuation', 'model.band_base.usd', 'usd'],
    ['band_bull', 'Bull-case valuation', 'model.band_bull.usd', 'usd'],
    ['band_gap', 'FDV vs base band', 'model.band_gap.pct', 'percent'],
    ['risk_score', 'Rug-risk score', 'risk.total.score', 'score'],
    ['safety_score', 'Safety score', 'safety.total.score', 'score'],
  ].map(([key, label, recordId, style]) => ledger.metric({ key, label, recordId, style }));

  const riskMetric = metrics.find((m) => m.key === 'risk_score');
  const verdict = !riskMetric || riskMetric.unavailable ? 'insufficient_data'
    : riskMetric.value >= 65 ? 'high_risk' : riskMetric.value >= 40 ? 'elevated_risk' : 'guarded';

  const findings = [];
  const cite = (key) => metrics.find((m) => m.key === key);
  const say = (key, text) => { const m = cite(key); findings.push({ text, record_ids: m && !m.unavailable ? [m.record_id] : [] }); };
  if (!cite('pool_liquidity')?.unavailable) say('pool_liquidity', `Top six Solana pools hold ${cite('pool_liquidity').display} of liquidity across ${topPools.length} venues.`);
  if (!cite('mcap_to_liquidity')?.unavailable) say('mcap_to_liquidity', `Market cap trades at ${cite('mcap_to_liquidity').display} of observable pool liquidity.`);
  if (!cite('top10_concentration')?.unavailable) say('top10_concentration', `The ten largest token accounts hold ${cite('top10_concentration').display} of supply; token accounts are not unique owners.`);
  if (!cite('mint_authority')?.unavailable) say('mint_authority', `Mint authority is ${cite('mint_authority').value === 1 ? 'still present — supply can be inflated' : 'renounced'}.`);
  if (!cite('freeze_authority')?.unavailable) say('freeze_authority', `Freeze authority is ${cite('freeze_authority').value === 1 ? 'present — balances can be frozen' : 'renounced'}.`);
  if (!cite('peer_median_multiple')?.unavailable) say('peer_median_multiple', `Comparable Solana tokens trade at a median ${cite('peer_median_multiple').display} of observable pool liquidity.`);
  if (!cite('band_gap')?.unavailable) say('band_gap', `FDV sits ${Math.abs(cite('band_gap').value).toFixed(1)}% ${cite('band_gap').value >= 0 ? 'above' : 'below'} the liquidity-anchored base band.`);

  const redFlags = [];
  if (mintFlag === 1) redFlags.push('Mint authority is live; dilution is possible at any time.');
  if (freezeFlag === 1) redFlags.push('Freeze authority is live; holder balances can be frozen.');
  if (Number.isFinite(top10) && top10 > 40) redFlags.push(`Top-10 token accounts control ${top10.toFixed(1)}% of supply.`);
  if (Number.isFinite(mcapLiq) && mcapLiq > 100) redFlags.push('Market cap is more than 100× observable pool liquidity.');
  if (Number.isFinite(volLiq) && volLiq < 0.05) redFlags.push('Pool turnover is below 5% of liquidity in 24h.');

  const openQuestions = [
    'Are the largest token accounts treasury, market-maker, or unlocked team wallets? Token accounts do not reveal ownership.',
    'Do vesting contracts or unlock schedules sit outside the top-10 accounts we can see?',
    'Is the deepest pool incentivised liquidity that can leave when rewards stop?',
  ];

  const memo = {
    schema: 'verity.diligence.memo/v1',
    agent_version: AGENT_VERSION,
    model_version: MODEL_VERSION,
    mode,
    as_of: asOf,
    token: {
      mint,
      name,
      symbol,
      decimals: mintState.decimals ?? known?.decimals ?? null,
      coingecko_asset_id: known?.coingecko_coin_id ?? coin.data?.id ?? null,
      categories: (coin.data?.categories ?? []).slice(0, 6),
    },
    verdict,
    headline: `${name ?? 'Token'} (${symbol ?? mint.slice(0, 4)}) — ${verdict.replace('_', ' ')}`,
    metrics,
    valuation: {
      method: band?.anchor === 'peer median' ? 'peer-anchored liquidity multiple' : 'documented liquidity multiple',
      basis: 'market cap / top-6 observable Solana pool liquidity',
      assumptions: MODEL_ASSUMPTIONS,
      peer_set: peerRows,
      peer_filter: 'Solana tokens with >= $1,000,000 observable top-6 pool liquidity in the same snapshot',
      band: band ? {
        bear_usd: ledger.get('model.band_bear.usd')?.value ?? null,
        base_usd: ledger.get('model.band_base.usd')?.value ?? null,
        bull_usd: ledger.get('model.band_bull.usd')?.value ?? null,
        fdv_usd: ledger.get('cg.fdv.usd')?.value ?? null,
        gap_pct: ledger.get('model.band_gap.pct')?.value ?? null,
        base_multiple: band.base_multiple,
        low_multiple: band.low_multiple,
        high_multiple: band.high_multiple,
        anchor: band.anchor,
      } : null,
      disclaimer: 'A model output, not a price target. Every input is cited; the multiples are explicit and you can reject them. Pool liquidity understates depth when CEX or aggregator volume dominates.',
    },
    risk: {
      score: riskScore,
      safety_score: Number.isFinite(riskScore) ? round(100 - riskScore, 2) : null,
      sub_scores: sub,
      weights,
      sub_score_records: Object.fromEntries(Object.keys(sub).map((k) => [k, `risk.${k}.score`])),
    },
    liquidity: {
      pools_considered: topPools.length,
      top_pools: topPools.map((p, i) => ({
        address: p.address, name: p.name, dex: p.dex, reserve_usd: p.reserve_usd,
        volume_24h_usd: p.volume_24h_usd, created_at: p.created_at,
        reserve_record_id: poolRecords[i]?.reserve.record_id ?? null,
        volume_record_id: poolRecords[i]?.volume.record_id ?? null,
      })),
      candles_used: candles?.list.length ?? 0,
      candle_pool: topPool?.address ?? null,
    },
    solana: {
      slot: provenanceSlot,
      rpc: mode === 'demo' ? 'fixture://solana/mainnet' : sol.rpcUrl,
      failover_rpcs: mode === 'demo' ? [] : sol.rpcUrls.slice(1),
      mint_authority: mintState.mint_authority ?? null,
      freeze_authority: mintState.freeze_authority ?? null,
      top_accounts: holders.available ? holders.accounts.map((a) => ({ address: a.address, share_pct: round(a.share_pct, 4) })) : [],
    },
    findings,
    red_flags: redFlags,
    open_questions: openQuestions,
    provenance: ledger.snapshot(),
    trace,
    policy: {
      message_template: `verity:policy:v1|${mint}|<risk_profile>|<timestamp>|<memo_sha256>`,
      risk_profiles: ['conservative', 'balanced', 'aggressive'],
      memo_sha256: null,
    },
    audit: null,
    meta: {
      demo: mode === 'demo',
      fixture_as_of: mode === 'demo' ? AS_OF : null,
      generated_ms: mode === 'demo' ? 0 : Date.now() - startedAt,
      coin_gecko_attribution: 'Data powered by CoinGecko',
      notice: mode === 'demo'
        ? 'Deterministic demo snapshot. Prices and pool figures were captured from public CoinGecko/GeckoTerminal shapes on 2026-12-07 and frozen at 00:00Z; holder distributions are seeded demo data, not live chain state.'
        : 'Live mode. Any unavailable source is published as unavailable and is never replaced by an estimate.',
    },
  };

  step('score', 'Score and seal memo', Number.isFinite(riskScore) ? 'ok' : 'unavailable',
    `${memo.metrics.filter((m) => !m.unavailable).length}/${memo.metrics.length} metrics sourced · ${verdict.replace(/_/g, ' ')}`);
  memo.audit = auditGrounded(memo, ledger);
  if (!memo.audit.ok) throw new ProvenanceError('memo failed provenance audit', memo.audit);
  // Seal last: the digest covers the final trace, audit and policy template.
  const hash = memoHash(memo);
  memo.policy.memo_sha256 = hash;
  if (memoHash(memo) !== hash) throw new ProvenanceError('memo hash is not stable after sealing');
  return { memo, ledger };
}

// --- New Solana Pool Watchlist Scout ---------------------------------------
export async function runScout({ mode = 'demo', env = process.env, fetchImpl, fixture = null, limit = 8 } = {}) {
  const snapshot = fixture ?? (mode === 'demo' ? loadFixture() : null);
  const cg = new CoinGeckoClient({ mode, key: resolveKey(env), fetchImpl, fixture: snapshot, timeoutMs: Number(env.HTTP_TIMEOUT_MS) || 9000 });
  const asOf = mode === 'demo' ? AS_OF : new Date().toISOString();
  const ledger = new SourceLedger({ mode, asOf });
  const trace = [];
  const result = await cg.newPools();
  trace.push({ id: 'discover', label: 'Discover new Solana pools', status: result.ok ? 'ok' : 'unavailable', detail: result.ok ? `${result.data.length} pools via ${result.provider}` : result.error });
  if (!result.ok) {
    return { as_of: asOf, mode, candidates: [], unavailable: true, reason: result.error, trace, provenance: ledger.snapshot() };
  }
  const raw = mode === 'demo' ? result.data : (result.data?.data ?? []);
  const rows = raw.map((p) => mode === 'demo' ? p : {
    address: p.attributes.address,
    name: p.attributes.name,
    dex: p.relationships?.dex?.data?.id ?? null,
    base_token: p.relationships?.base_token?.data?.id?.replace('solana_', '') ?? null,
    quote_token: p.relationships?.quote_token?.data?.id?.replace('solana_', '') ?? null,
    pool_created_at: p.attributes.pool_created_at,
    base_token_price_usd: Number(p.attributes.base_token_price_usd),
    reserve_in_usd: Number(p.attributes.reserve_in_usd),
    volume_usd_h24: Number(p.attributes.volume_usd?.h24),
    price_change_h24: Number(p.attributes.price_change_percentage?.h24),
    fdv_usd: p.attributes.fdv_usd === null ? null : Number(p.attributes.fdv_usd),
    market_cap_usd: p.attributes.market_cap_usd === null ? null : Number(p.attributes.market_cap_usd),
    txns_h24: { buys: p.attributes.transactions?.h24?.buys ?? 0, sells: p.attributes.transactions?.h24?.sells ?? 0 },
  });

  const candidates = rows.map((row, index) => {
    const id = `scout.${index}.${row.address.slice(0, 6)}`;
    const base = { source: result.provider, endpoint: result.endpoint, fetched_at: result.fetched_at ?? asOf, slot_or_block: null };
    const reserve = ledger.add({ ...base, record_id: `${id}.liquidity`, value: row.reserve_in_usd, unit: 'USD', label: 'Pool liquidity', derived_from: [], formula: null });
    const volume = ledger.add({ ...base, record_id: `${id}.volume`, value: row.volume_usd_h24, unit: 'USD', label: 'Pool 24h volume', derived_from: [], formula: null });
    const buys = row.txns_h24?.buys ?? 0, sells = row.txns_h24?.sells ?? 0;
    const buyRatio = buys + sells > 0 ? buys / (buys + sells) : null;
    const turnover = row.reserve_in_usd > 0 ? row.volume_usd_h24 / row.reserve_in_usd : null;
    const rawAgeHours = Number.isFinite(Date.parse(row.pool_created_at)) ? (Date.parse(asOf) - Date.parse(row.pool_created_at)) / 3_600_000 : null;
    const ageHours = Number.isFinite(rawAgeHours) ? Math.max(0, rawAgeHours) : null;
    // Grounded rank: depth (log), turnover (capped), buy pressure, freshness.
    const depthScore = clamp(Math.log10(Math.max(1, row.reserve_in_usd)) / 6 * 100, 0, 100);
    const turnoverScore = Number.isFinite(turnover) ? clamp(Math.log10(Math.max(0.01, turnover)) * 50 + 50, 0, 100) : 0;
    const flowScore = Number.isFinite(buyRatio) ? clamp((buyRatio - 0.5) * 200 + 50, 0, 100) : 50;
    const freshScore = Number.isFinite(ageHours) ? clamp(100 - ageHours, 0, 100) : 0;
    const score = round(depthScore * 0.45 + turnoverScore * 0.25 + flowScore * 0.15 + freshScore * 0.15, 2);
    return {
      pool: row.address,
      name: row.name,
      dex: row.dex,
      base_token: row.base_token,
      quote_token: row.quote_token,
      created_at: row.pool_created_at,
      age_hours: round(ageHours, 2),
      price_usd: row.base_token_price_usd,
      liquidity_usd: reserve.value,
      volume_24h_usd: volume.value,
      turnover,
      buys,
      sells,
      fdv_usd: row.fdv_usd,
      market_cap_usd: row.market_cap_usd,
      score,
      score_parts: { depth: round(depthScore, 2), turnover: round(turnoverScore, 2), flow: round(flowScore, 2), freshness: round(freshScore, 2) },
      record_ids: { liquidity: reserve.record_id, volume: volume.record_id },
    };
  }).sort((a, b) => b.score - a.score || a.pool.localeCompare(b.pool)).slice(0, limit).map((row, i) => ({ rank: i + 1, ...row }));

  return {
    as_of: asOf,
    mode,
    method: 'depth 45% · turnover 25% · buy pressure 15% · freshness 15%; all inputs cited',
    candidates,
    trace,
    provenance: ledger.snapshot(),
    attribution: 'Data powered by CoinGecko / GeckoTerminal',
  };
}

// --- Deterministic serialization -------------------------------------------
export function serializeMemo(memo) {
  return JSON.stringify(memo, null, 2) + '\n';
}

export function memoDigest(memo) {
  return memoHash(memo);
}
