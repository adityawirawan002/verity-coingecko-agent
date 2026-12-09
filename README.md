# Verity — grounded Solana token diligence

**Every number has a paper trail.**

## Live demo

- **Live URL:** [https://verity-agent.moni-craft.workers.dev](https://verity-agent.moni-craft.workers.dev)
- **Public repository:** [https://github.com/adityawirawan002/verity-coingecko-agent](https://github.com/adityawirawan002/verity-coingecko-agent)
- Default `mode=demo` is instant, deterministic, and offline; use `?mode=live` for live CoinGecko/GeckoTerminal + Solana RPC.


Verity is an autonomous diligence agent for Solana tokens. Give it a mint; it resolves the token through CoinGecko, ranks its Solana pools, reads hourly candles, pulls the mint account, supply and largest token accounts from Solana RPC, then writes a one-page memo in which **every numeric claim carries a source record** — endpoint, `fetched_at`, `slot_or_block`, `record_id` and, for derived figures, the parent records and formula that produced it.

If a source is missing, Verity prints **unavailable** and records a refusal. It does not estimate, interpolate or invent a number.

Built for the Superteam Earn **Long Tail: AI Agents with CoinGecko Data** hackathon (AI Agents track).

---

## Quickstart

Requires **Node.js 22 or newer**. There are no dependencies and no build step.

```bash
git clone https://github.com/adityawirawan002/verity-coingecko-agent.git
cd verity-coingecko-agent
cp .env.example .env   # optional; MODE=demo is the default
npm test               # zero runtime dependencies, node --test
MODE=demo npm start    # http://127.0.0.1:4173 — fully offline, deterministic
```

Open `http://127.0.0.1:4173`, press **JUP**, **BONK** or **JTO**, then click any number in the memo to open its provenance record. `npm run demo` is the same as `MODE=demo npm start`.

Live mode (real CoinGecko + Solana RPC):

```bash
# .env
MODE=live
COINGECKO_API_KEY=            # optional Analyst/Pro key; blank = public API + GeckoTerminal
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
HTTP_TIMEOUT_MS=9000

MODE=live npm start
```

A CoinGecko Analyst/Pro key is optional. With `COINGECKO_API_KEY` or `COINGECKO_PRO_API_KEY` set, requests go to `https://pro-api.coingecko.com/api/v3` with the `x-cg-pro-api-key` header, including the onchain endpoints. Without a key, Verity uses `https://api.coingecko.com/api/v3` plus `https://api.geckoterminal.com/api/v2`. Either way, logs and error strings pass through a redactor and never contain the key.

### Cloudflare Worker deploy

`wrangler.toml` is committed, `main = dist/worker.mjs`, and the build script is zero-dependency. Never commit API keys or add them to `wrangler.toml`; use encrypted Worker secrets only.

```bash
npm test
npm run build                  # writes dist/worker.mjs
npx wrangler deploy

# Optional encrypted secrets (never stored in the repo or shell history)
# npx wrangler secret put COINGECKO_API_KEY
# npx wrangler secret put SOLANA_RPC_URL
```

The live Worker probes one primary Solana RPC and then fails over per method through the deduplicated chain `[env.SOLANA_RPC_URL, https://api.mainnet-beta.solana.com, https://solana.api.pocket.network, https://solana-rpc.publicnode.com]`. `/api/health?mode=live` reports the actual effective primary endpoint and its failover list. Public RPCs may rate-limit indexed methods such as `getTokenLargestAccounts`; missing data is published as explicit `unavailable` provenance, never guessed.

CLI memo (deterministic, prints the full JSON memo to stdout and the SHA-256 to stderr):

```bash
npm run memo -- JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN
```

### API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | mode, provider, key-configured flag (never the key), rate-limit cap, RPC config |
| `GET` | `/api/diligence?mint=<base58>` | full memo + provenance ledger + agent trace |
| `GET` | `/api/scout` | ranked new-Solana-pool shortlist |
| `GET` | `/api/fixtures` | demo presets and frozen snapshot timestamp |
| `POST` | `/api/policy/prepare` | builds the exact `verity:policy:v1|…` message for a memo |
| `POST` | `/api/policy/verify` | verifies an Ed25519 signature over that message |
| `POST` | `/api/policy/demo-sign` | ephemeral in-memory Ed25519 receipt for the signature tester |
| `GET` | `/` | the web UI |

---

## How CoinGecko API is used

CoinGecko is the market and onchain context layer, not a decorative price ticker. Each call below feeds a specific memo field, and every field keeps its endpoint in the source ledger.

| CoinGecko endpoint | Used for | Memo record |
| --- | --- | --- |
| `GET /simple/token_price/solana?contract_addresses=…&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_24hr_change=true` | spot price, market cap, 24h volume, 24h change | `cg.price.usd`, `cg.market_cap.usd`, `cg.volume_24h.usd`, `cg.change_24h.pct` |
| `GET /coins/solana/contract/{address}` | asset id, categories, circulating supply, FDV, ATH | `cg.circulating_supply.tokens`, `cg.fdv.usd`, `cg.ath.usd` |
| `GET /onchain/networks/solana/tokens/{address}` (Analyst/Pro) | token identity and indexed reserve/volume totals | trace + identity |
| `GET /onchain/networks/solana/tokens/{address}/pools` (Analyst/Pro) | pool ranking, reserve depth, 24h pool volume, DEX, creation time | `derived.pool_liquidity.usd`, `derived.pool_volume_24h.usd` |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=24` (Analyst/Pro) | hourly candles on the deepest pool | `derived.hourly_volatility.pct`, `derived.drawdown_24h.pct` |
| `GET /onchain/networks/solana/new_pools` (Analyst/Pro) | new-pool scout input | `/api/scout` candidates |

**Public fallback.** When no key is configured, the same shapes are fetched from `https://api.coingecko.com/api/v3` and the GeckoTerminal public API `https://api.geckoterminal.com/api/v2` (`/networks/solana/tokens/{address}`, `…/pools`, `…/pools/{pool}/ohlcv/hour`, `/networks/solana/new_pools`). The client tries the Pro endpoint first when a key exists, and falls back to GeckoTerminal if the Pro call fails, marking the record with the provider that actually answered.

**Rate limiting and caching.** Every request passes a local limiter capped at **390 requests/minute** (below 400 RPM) with a 120 ms minimum gap, and a **5-minute in-memory cache**. A 429 or 5xx gets at most **one short retry**, then the source is marked unavailable — public Solana and CoinGecko endpoints rate-limit aggressively and the agent must degrade in seconds, not hang.

**Attribution.** The UI shows a persistent **“Data powered by CoinGecko”** badge in the masthead, the memo footer repeats the attribution, and `/api/scout` returns an attribution string. No CoinGecko data is presented without it.

**What CoinGecko drives.** Market cap, FDV, volume, circulating supply, pool depth, pool turnover, volatility and the peer multiple set all come from CoinGecko/GeckoTerminal. The valuation band is *anchored* on CoinGecko pool liquidity and peer multiples; the risk score is a function of CoinGecko-derived liquidity/turnover/volatility plus Solana authority and holder data. Remove CoinGecko and the memo has no market, liquidity or valuation section — the product stops working, by design.

---

## How Solana is used

Verity reads Solana directly; it does not trust an indexer for chain state.

| RPC method | Purpose | Provenance |
| --- | --- | --- |
| `getSlot` | chain head at run time | trace + record slot |
| `getAccountInfo(mint, {encoding:"jsonParsed"})` | mint authority, freeze authority, decimals, raw supply | `sol.mint_authority.flag`, `sol.freeze_authority.flag` |
| `getTokenSupply(mint)` | authoritative on-chain total supply | `sol.supply.tokens` |
| `getTokenLargestAccounts(mint)` | top-10 token-account concentration | `sol.top10_concentration.pct`, `sol.top1_concentration.pct` |
| `getLatestBlockhash` | recent blockhash for the optional memo transaction | unsigned transaction builder |

The **`slot_or_block`** on every record is the slot returned by the RPC context for that read (`context.slot`), not a wall-clock guess. Holder concentration is computed as `account.amount / total_supply` and is labelled **token accounts**, not unique owners — one custodian can hold many accounts, and one wallet can hold several.

**Wallet-bound policy receipt (real Ed25519).** The browser asks Phantom or Solflare to sign the exact UTF-8 message:

```
verity:policy:v1|<mint>|<risk_profile>|<timestamp>|<memo_sha256>
```

The wallet signs locally; only `{ address, message, signature }` reaches the server. `src/policy.mjs` decodes base58, rebuilds an Ed25519 SPKI public key from the 32-byte Solana address, and verifies with `node:crypto`. A tampered memo hash, a signature over a different message, or a different wallet address all fail verification. The same endpoint powers the **Signature tester**, which generates an ephemeral Ed25519 key in memory, signs the memo's message, verifies it, and demonstrates that the tampered hash is rejected — the key is never written to disk.

**Optional on-chain receipt.** `buildMemoTransaction()` builds an **unsigned** legacy Solana message containing a Memo Program instruction (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) with the policy message, for wallets that prefer an on-chain receipt. Verity never signs, submits, holds keys or moves funds.

**Graceful live degradation.** On 429/5xx/timeout the RPC client retries once with a short backoff, then returns `ok:false`. The agent records the source as `unavailable`, drops the dependent metric, and still produces a provenance-complete memo. Offline tests never depend on the network.

---

## What was built from 1 Dec onwards

Verity is a **new, separate product** built from 1 December 2026 for this hackathon. It reuses only pure, previously written valuation *concepts* from an internal research prototype (market-cap-to-liquidity multiples, bear/base/bull bands, risk sub-scores); no code, keys, APIs or data from that prototype are shipped here, and no prior product is being resubmitted. Everything in this repository — provenance ledger, CoinGecko/GeckoTerminal client, Solana RPC client, agent loop, scout, policy receipts, HTTP server, UI, fixtures and tests — was written for Verity during the build window.

---

## Demo video

- **2m17s Walkthrough Video (1280×720 WebM, captioned)**: [https://github.com/adityawirawan002/verity-coingecko-agent/releases/download/v1.0.0/verity-demo.webm](https://github.com/adityawirawan002/verity-coingecko-agent/releases/download/v1.0.0/verity-demo.webm)
- **GitHub Release (v1.0.0)**: [https://github.com/adityawirawan002/verity-coingecko-agent/releases/tag/v1.0.0](https://github.com/adityawirawan002/verity-coingecko-agent/releases/tag/v1.0.0)
- **Live Edge Demo (deterministic offline fixtures)**: [https://verity-agent.moni-craft.workers.dev](https://verity-agent.moni-craft.workers.dev)
- **Live Analyst Pro Mode (real CoinGecko Pro Onchain API + Solana RPC)**: [https://verity-agent.moni-craft.workers.dev/?mode=live](https://verity-agent.moni-craft.workers.dev/?mode=live)

### Storyboard (2:17 total)
1. **0:00–0:15** — Landing desk (`Data powered by CoinGecko`), deterministic vs live mode banner, Solana mint input.
2. **0:15–0:50** — Autonomous 7-step JUP diligence trace, deterministic memo SHA-256, clickable provenance inspector (`cg.fdv.usd`, `derived.pool_liquidity.usd` with 6 clickable parent pool records), and full 45-record source ledger.
3. **0:50–1:20** — Liquidity-anchored peer valuation band (Bear / Base Peer Median / Bull vs FDV) and Solana on-chain risk signals (mint/freeze authority renounced, top-10 concentration bar, Solana slot provenance).
4. **1:20–1:45** — Ed25519 wallet policy receipt verification (`VERIFIED` + `tamper_rejected: true`), unsigned Solana Memo transaction builder, and New Solana Pool Watchlist Scout.
5. **1:45–2:17** — Zero-hallucination refusal proof on an unindexed mint (`INSUFFICIENT DATA`, `0/24` sourced, zero fabricated figures) followed by a second grounded BONK memo.

## Attribution

- Market, pool and onchain market data: **CoinGecko** and **GeckoTerminal**. Data powered by CoinGecko. See the [CoinGecko attribution guide](https://www.coingecko.com/en/api/attribution).
- Chain state: **Solana** JSON-RPC (`getAccountInfo`, `getTokenSupply`, `getTokenLargestAccounts`, `getLatestBlockhash`, `getSlot`).
- Memo Program: `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`.
- Typeface: system serif/sans stacks only; no third-party font files are bundled.
- License: MIT (see `LICENSE`).

Verity is not financial advice. It reports cited data and explicit model output; it does not execute trades, hold keys, or move funds.

---

## Model provenance

The valuation band is deliberately simple and inspectable:

```
peer_multiple   = peer market_cap_usd / peer top-6 pool liquidity_usd
base_band_usd   = this token's top-6 pool liquidity_usd × median(peer_multiple)
bear_band_usd   = liquidity × min(peer_multiple)
bull_band_usd   = liquidity × max(peer_multiple)
```

Peer filter: Solana tokens with **≥ $1,000,000** observable top-6 pool liquidity in the same snapshot (demo set: RAY, ORCA, WIF; PYTH and RENDER are captured but excluded by the floor, which is visible in the fixture). Every peer multiple is its own ledger record (`peer.<symbol>.mcap_liq.ratio`) and the band records name those parents.

Risk score (0 = low risk, 100 = high risk), weighted mean of available sub-scores:

| Sub-score | Weight | Formula |
| --- | --- | --- |
| concentration | 30% | `clamp((top10_pct − 15) / 45 × 100, 0, 100)` |
| authority | 20% | mint authority present = 45, freeze authority present = 35, summed |
| depth | 25% | `clamp((mcap/liq − 20) / 80 × 100, 0, 100)` |
| turnover | 15% | `clamp((0.5 − vol/liq) / 0.5 × 100, 0, 100)` |
| volatility | 10% | `clamp(hourly_sigma / 3 × 100, 0, 100)` |

Missing sub-scores are excluded and the remaining weights renormalised; if none remain, the score is `unavailable`. The memo states this and shows each sub-score. The model is a lens on relative pricing, not a price target.

---

## Determinism (MODE=demo)

`MODE=demo` opens **no sockets**. It reads `fixtures/demo-snapshot.json`, a frozen snapshot at **`2026-12-07T00:00:00Z`** containing three real Solana tokens (JUP, BONK, JTO), real CoinGecko market figures and real GeckoTerminal pool/candle shapes captured on 2026-12-07, plus seeded demo holder distributions and a demo new-pool list. Because the fixture is fixed and serialization is canonical, two runs produce **byte-identical memos and the same SHA-256**. The test suite asserts this directly, and also asserts that `fetch` is never called in demo mode.

The memo hash covers the memo with the digest field nulled, so sealing is idempotent; `auditGrounded()` then re-checks that every numeric metric matches its ledger record and that every derived record's parents exist.

---

## Architecture

```
src/provenance.mjs  strict SourceLedger, refusals, canonical hash, audit
src/coingecko.mjs   Pro + public CoinGecko / GeckoTerminal client, 390 RPM, 5-min cache, redaction
src/solana.mjs      JSON-RPC client, mint parsing, holder concentration, 1-retry backoff
src/agent.mjs       autonomous loop: identity → chain → market → pools → candles → derive → score → memo; scout
src/policy.mjs      base58, Ed25519 receipt verify, unsigned Memo Program transaction
src/server.mjs      zero-dependency HTTP API + static UI
src/cli.mjs         deterministic memo printer
public/             editorial research-desk UI (HTML/CSS/ES modules, no framework)
fixtures/           frozen demo snapshot
test/               node --test suite
```

Single Node process, no database, no queue, no external service beyond the two APIs. The demo cache is per-process and immutable per mint.

---

## Verification

```bash
node --test test/verity.test.mjs
```

The suite covers: demo determinism and per-token hash uniqueness; no-network demo mode; strict ledger rejection of unsourced/malformed/string numbers; refusal of metrics with no record; detection of a fabricated number injected after the fact; every numeric metric resolving to a ledger record with existing parents; Ed25519 valid/tampered/wrong-key cases; policy message parsing; base58 and unsigned memo transaction layout; all HTTP endpoints plus UI HTML, CSS, path traversal, and demo signing; live Solana + GeckoTerminal smoke test that passes with an explicit diagnostic when public endpoints rate-limit; live memo provenance completeness; secret-pattern scan across the repo; key redaction; holder concentration math.

### Screenshots

| | |
| --- | --- |
| Agent trace + memo | Provenance inspector |
| --- | --- |
| ![Agent trace and memo](screenshots/1-memo.png) | ![Provenance inspector](screenshots/2-provenance.png) |
| Valuation band, risk and findings | Policy receipt + new-pool scout |
| ![Valuation and findings](screenshots/3-valuation.png) | ![Policy receipt and scout](screenshots/4-policy-scout.png) |

---

## Limitations (stated in the product, not hidden)

- `getTokenLargestAccounts` returns **token accounts**, not owners; concentration is an upper bound on entity control, not proof.
- GeckoTerminal pool reserves omit CEX books, RFQ desks and off-chain market makers; a high market-cap-to-liquidity multiple can mean thin on-chain depth *or* a token that trades elsewhere.
- The demo holder distribution is seeded demo data; live mode uses real chain state or says unavailable.
- Public RPC endpoints rate-limit; live runs may legitimately show several `unavailable` metrics. That is the intended honest behavior.
- The valuation band is a peer-anchored heuristic with explicit assumptions, not a forecast.
