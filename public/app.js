// Verity browser client — no framework, no build step.
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  memo: null,
  ledger: new Map(),
  selected: null,
  risk: 'balanced',
  wallet: null,
  running: false,
};

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = (n) => {
  if (!Number.isFinite(Number(n))) return '—';
  const v = Number(n), a = Math.abs(v);
  if (a >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
  if (a >= 1e3) return '$' + Math.round(v / 1e3) + 'K';
  return '$' + v.toFixed(0);
};
const num = (n, digits = 2) => (Number.isFinite(Number(n)) ? Number(n).toFixed(digits) : '—');
const short = (s, head = 6, tail = 5) => (s && s.length > head + tail + 1 ? `${s.slice(0, head)}…${s.slice(-tail)}` : s || '—');

function toast(message) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  el.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:#15171c;color:#f2efe7;padding:10px 16px;font:12px/1.4 ui-monospace,monospace;z-index:99;border-left:3px solid #a8432a;max-width:80vw';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function api(path, options) {
  const res = await fetch(path, { headers: { accept: 'application/json', ...(options?.headers || {}) }, ...options });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
  return body;
}

async function checkHealth() {
  const el = $('#health');
  try {
    const h = await api('/api/health');
    el.textContent = `${h.mode} · ${h.coingecko.provider}`;
    el.className = 'health ok';
    el.title = `server ${h.version} · node ${h.node} · ${h.coingecko.rate_limit_per_min} RPM cap · key ${h.coingecko.key_configured ? 'configured' : 'absent'}`;
    $('#mode-label').textContent = h.mode;
    $('#mode-pill').dataset.mode = h.mode;
    $('#mode-pill').title = h.mode === 'demo' ? `offline deterministic snapshot · ${h.demo_as_of}` : 'live CoinGecko + Solana RPC';
  } catch {
    el.textContent = 'offline';
    el.className = 'health bad';
  }
}

async function loadPresets() {
  try {
    const data = await api('/api/fixtures');
    const box = $('#presets');
    box.innerHTML = data.presets.map((p) => `<button class="preset" data-preset="${esc(p.mint)}" title="${esc(p.name)}">${esc(p.symbol)}</button>`).join('');
  } catch { /* demo fixtures optional */ }
}

const TRACE_STEPS = [
  ['identity', 'Resolve identity', 'CoinGecko token metadata'],
  ['market', 'Market snapshot', 'CoinGecko simple/token_price'],
  ['liquidity', 'Rank Solana pools', 'GeckoTerminal pools + reserves'],
  ['candles', 'Fetch hourly OHLCV', 'pool candles → volatility'],
  ['chain', 'Read Solana mint + holders', 'RPC account, supply, largest'],
  ['derive', 'Derive metrics', 'each derived record names parents'],
  ['score', 'Score + write memo', 'risk band, findings, SHA-256'],
];

function renderTrace(running = true) {
  const box = $('#trace');
  box.innerHTML = TRACE_STEPS.map(([id, label, detail], i) => {
    const status = running ? (i === 0 ? 'running' : 'idle') : 'idle';
    return `<li class="trace-item ${status}" data-step="${id}"><span class="trace-dot"></span><span class="trace-label">${esc(label)}</span><span class="trace-detail">${esc(detail)}</span></li>`;
  }).join('');
}

function paintTrace(trace) {
  const box = $('#trace');
  if (!trace?.length) return;
  box.innerHTML = trace.map((step) => `<li class="trace-item ${esc(step.status)}"><span class="trace-dot"></span><span class="trace-label">${esc(step.label)}</span><span class="trace-detail">${esc(step.detail)}</span></li>`).join('');
}

function indexLedger(memo) {
  state.ledger = new Map((memo.provenance?.records ?? []).map((r) => [r.record_id, r]));
  state.refusals = memo.provenance?.refusals ?? [];
  $('#inspector-count').textContent = `${state.ledger.size} records`;
}

function metric(key) {
  return state.memo?.metrics.find((m) => m.key === key) ?? null;
}

function metricButton(key, { style = '' } = {}) {
  const m = metric(key);
  if (!m) return '<span class="metric-value unavailable">—</span>';
  if (m.unavailable) return `<button class="metric-value unavailable" data-record="${esc(m.record_id ?? '')}" title="${esc(m.reason)}">unavailable</button>`;
  return `<button class="metric-value ${style}" data-record="${esc(m.record_id)}" title="Inspect ${esc(m.record_id)}">${esc(m.display)}</button>`;
}

function renderBand(memo) {
  const band = memo.valuation?.band;
  if (!band || !Number.isFinite(band.bear_usd)) {
    return '<p class="micro">Valuation band unavailable: pool liquidity could not be sourced. Verity refuses to print an invented range.</p>';
  }
  // The band gets its own local scale (bear..bull). FDV often sits far outside
  // it, so it is shown as a labelled overflow rather than stretching the axis
  // into a mostly-empty line.
  const lo = band.bear_usd / 1.12;
  const hi = band.bull_usd * 1.12;
  const pos = (v) => Math.max(0, Math.min(100, ((v - lo) / (hi - lo)) * 100));
  const pBear = pos(band.bear_usd), pBase = pos(band.base_usd), pBull = pos(band.bull_usd);
  const fdv = Number.isFinite(band.fdv_usd) ? band.fdv_usd : null;
  const overflow = fdv !== null && fdv > hi;
  const gapMultiple = fdv !== null && band.base_usd > 0 ? fdv / band.base_usd : null;
  const cell = (label, value, sub, cls = '') => `
    <div class="band-cell ${cls}">
      <span class="band-cell-label">${esc(label)}</span>
      <b>${usd(value)}</b>
      <span class="band-cell-mul">${esc(sub)}</span>
    </div>`;
  return `
    <div class="band">
      <div class="band-track">
        <div class="band-fill" style="left:${pBear}%;width:${Math.max(1, pBull - pBear)}%"></div>
        <div class="band-marker" style="left:${pBear}%"></div>
        <div class="band-marker base" style="left:${pBase}%"></div>
        <div class="band-marker" style="left:${pBull}%"></div>
        ${overflow ? '<div class="band-overflow" title="FDV is above the band; see the FDV card"><span>FDV →</span></div>' : ''}
      </div>
      <div class="band-cells">
        ${cell('Bear', band.bear_usd, band.low_multiple + '× liquidity')}
        ${cell('Base · peer median', band.base_usd, band.base_multiple + '× liquidity', 'is-base')}
        ${cell('Bull', band.bull_usd, band.high_multiple + '× liquidity')}
        ${fdv !== null ? cell('FDV now', fdv, gapMultiple ? gapMultiple.toFixed(1) + '× base band' : 'current FDV', 'is-fdv') : ''}
      </div>
    </div>
    <div class="band-legend">
      <span><i style="background:var(--teal-soft);border:1px solid var(--teal)"></i>liquidity-anchored band (local scale)</span>
      <span><i style="background:var(--teal)"></i>base (${esc(band.anchor)})</span>
      ${fdv !== null ? '<span><i style="background:var(--oxide)"></i>current FDV</span>' : ''}
    </div>`;
}

function renderConcentration(memo) {
  const accounts = memo.solana?.top_accounts ?? [];
  if (!accounts.length) return '<p class="micro">Holder concentration unavailable — largest-account RPC source missing. Not estimated.</p>';
  const colors = ['#a8432a', '#b65b3c', '#c47756', '#d0936f', '#d9ab8a', '#c8b79f', '#b5ab99', '#a49b8b', '#928a7c', '#827a6e'];
  const bars = accounts.map((a, i) => `<span style="width:${Math.max(0.4, a.share_pct)}%;background:${colors[i % colors.length]}" title="${esc(a.address)} · ${num(a.share_pct, 2)}%"></span>`).join('');
  return `
    <div class="concbar" role="img" aria-label="Top-10 token account shares">${bars}</div>
    <div class="conc-meta"><span>top-10 token accounts · ${num(memo.metrics.find(m => m.key === 'top10_concentration')?.value, 2)}% of supply</span><span>largest ${num(memo.metrics.find(m => m.key === 'top1_concentration')?.value, 2)}%</span></div>`;
}

function renderAuthorities(memo) {
  const m = memo.solana ?? {};
  const mintKnown = m.mint_authority !== undefined;
  const mintBadge = !mintKnown ? '<span class="badge unknown">mint auth unknown</span>'
    : m.mint_authority ? '<span class="badge bad">mint authority live</span>' : '<span class="badge good">mint authority renounced</span>';
  const freezeBadge = !mintKnown ? '<span class="badge unknown">freeze auth unknown</span>'
    : m.freeze_authority ? '<span class="badge bad">freeze authority live</span>' : '<span class="badge good">freeze authority renounced</span>';
  return `<div class="badges">${mintBadge}${freezeBadge}<span class="badge">slot ${m.slot ?? '—'}</span><span class="badge">${m.rpc === 'fixture://solana/mainnet' ? 'demo fixture' : 'live rpc'}</span></div>`;
}

function renderMemo(memo) {
  const t = memo.token;
  const v = memo.verdict;
  const risk = metric('risk_score');
  const safety = metric('safety_score');
  const poolRows = (memo.liquidity?.top_pools ?? []).map((p) => `<li><span class="pname">${esc(p.name)}<span class="dex">${esc(p.dex || 'dex')}</span></span><button class="pnum pool-num" data-record="${esc(p.reserve_record_id || '')}" title="Inspect this pool's reserve record">${usd(p.reserve_usd)}</button></li>`).join('');
  const findings = memo.findings.map((f) => {
    const cites = f.record_ids.map((id) => {
      const m = memo.metrics.find((x) => x.record_id === id);
      return m ? `<button class="cite" data-record="${esc(id)}">${esc(m.key)}</button>` : '';
    }).join('');
    return `<li>${esc(f.text)}${cites}</li>`;
  }).join('');

  return `
    <div class="memo-head">
      <h2 class="memo-title">${esc(t.name ?? 'Unknown token')} <span style="color:var(--ink-3)">${esc(t.symbol ? `· ${t.symbol}` : '')}</span>
        <small>${esc(short(t.mint, 10, 8))} · ${esc(t.categories.slice(0, 3).join(' / ') || 'uncategorised')}</small>
      </h2>
      <span class="verdict" data-v="${esc(v)}">${esc(v.replace(/_/g, ' '))}</span>
    </div>
    <div class="memo-hash"><b>memo sha-256</b><span>${esc(memo.policy.memo_sha256)}</span></div>

    <div class="metric-grid">
      <div class="metric"><span class="metric-label">Spot price</span>${metricButton('price')}<span class="metric-note">CoinGecko simple price</span></div>
      <div class="metric"><span class="metric-label">Market cap</span>${metricButton('market_cap')}<span class="metric-note">circulating × price</span></div>
      <div class="metric"><span class="metric-label">FDV</span>${metricButton('fdv')}<span class="metric-note">fully diluted</span></div>
      <div class="metric"><span class="metric-label">24h volume</span>${metricButton('volume_24h')}<span class="metric-note">CoinGecko aggregate</span></div>
      <div class="metric"><span class="metric-label">Pool liquidity</span>${metricButton('pool_liquidity')}<span class="metric-note">top-6 Solana pools</span></div>
      <div class="metric"><span class="metric-label">MCap / liquidity</span>${metricButton('mcap_to_liquidity')}<span class="metric-note">depth multiple</span></div>
      <div class="metric"><span class="metric-label">Top-10 accounts</span>${metricButton('top10_concentration')}<span class="metric-note">of on-chain supply</span></div>
      <div class="metric"><span class="metric-label">Rug-risk score</span>${metricButton('risk_score')}<span class="metric-note">${safety && !safety.unavailable ? `safety ${esc(safety.display)}` : 'sub-scores incomplete'}</span></div>
    </div>

    <section class="memo-section">
      <div class="section-head"><h3>Liquidity-anchored valuation</h3><span>${esc(memo.valuation.method)} · ${esc(memo.valuation.basis)}</span></div>
      ${renderBand(memo)}
      <div class="band-legend" style="margin-top:10px">
        <span>peer set: ${(memo.valuation.peer_set ?? []).map((p) => `${esc(p.symbol)} ${num(p.multiple, 1)}×`).join(' · ') || 'none qualified'}</span>
      </div>
      <p class="micro" style="margin-top:10px">${esc(memo.valuation.disclaimer)}</p>
    </section>

    <section class="memo-section">
      <div class="section-head"><h3>On-chain risk</h3><span>${esc(memo.solana.rpc)}</span></div>
      ${renderConcentration(memo)}
      ${renderAuthorities(memo)}
      <div class="badges" style="margin-top:10px">
        <span class="badge ${risk && risk.value >= 65 ? 'bad' : risk && risk.value >= 40 ? 'unknown' : 'good'}">risk ${risk && !risk.unavailable ? esc(risk.display) : 'unavailable'}</span>
        ${Object.entries(memo.risk.sub_scores ?? {}).map(([k, val]) => `<span class="badge">${esc(k)} ${val == null ? '—' : num(val, 0)}</span>`).join('')}
      </div>
    </section>

    <section class="memo-section">
      <div class="section-head"><h3>Findings</h3><span>each links to a record</span></div>
      <ul class="findings">${findings || '<li>No findings could be sourced.</li>'}</ul>
    </section>

    <section class="memo-section split">
      <div>
        <div class="section-head"><h3>Red flags</h3><span>${memo.red_flags.length}</span></div>
        ${memo.red_flags.length ? `<ul class="flag-list">${memo.red_flags.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : '<p class="micro">No threshold breach among the grounded checks.</p>'}
      </div>
      <div>
        <div class="section-head"><h3>Pool depth</h3><span>${memo.liquidity.pools_considered} pools</span></div>
        <ul class="pool-list">${poolRows || '<li class="micro">No pool source.</li>'}</ul>
      </div>
    </section>

    <section class="memo-section">
      <div class="section-head"><h3>Open questions</h3><span>what the data cannot settle</span></div>
      <ol class="question-list">${memo.open_questions.map((q) => `<li>${esc(q)}</li>`).join('')}</ol>
    </section>

    <section class="memo-section">
      <p class="micro">${esc(memo.meta.notice)} · ${esc(memo.meta.coin_gecko_attribution)}.</p>
    </section>`;
}

function selectRecord(recordId) {
  const record = state.ledger.get(recordId);
  state.selected = recordId;
  $$('.metric-value.is-open, .cite.is-open').forEach((el) => el.classList.remove('is-open'));
  $$(`[data-record="${CSS.escape(recordId)}"]`).forEach((el) => el.classList.add('is-open'));
  const body = $('#inspector-body');
  if (!record) {
    body.innerHTML = `<p class="inspector-empty">No record <code>${esc(recordId || '—')}</code>. This claim is refused.</p>`;
    return;
  }
  const parents = (record.derived_from ?? []).map((id) => {
    const p = state.ledger.get(id);
    return `<button class="parent-link" data-record="${esc(id)}">${esc(id)}${p ? ` · ${esc(p.value)} ${esc(p.unit)}` : ' · missing'}</button>`;
  }).join('');
  body.innerHTML = `
    <p class="rec-title">${esc(record.record_id)}</p>
    <div class="rec-value">${esc(record.value)}</div>
    <div class="rec-unit">${esc(record.unit)}</div>
    <dl class="rec-grid">
      <dt>source</dt><dd>${esc(record.source)}</dd>
      <dt>endpoint</dt><dd>${esc(record.endpoint)}</dd>
      <dt>fetched_at</dt><dd>${esc(record.fetched_at)}</dd>
      <dt>slot / block</dt><dd>${esc(record.slot_or_block ?? '—')}</dd>
      <dt>label</dt><dd>${esc(record.label ?? '—')}</dd>
    </dl>
    ${record.formula ? `<div class="rec-formula">${esc(record.formula)}</div>` : ''}
    ${parents ? `<div class="rec-parents"><h4>derived from</h4>${parents}</div>` : ''}`;
}

function renderLedger(memo) {
  const rows = (memo.provenance?.records ?? []).map((r) => `<tr><td class="rid">${esc(r.record_id)}</td><td>${esc(r.value)}</td><td>${esc(r.unit)}</td><td>${esc(r.source)}</td><td class="ep">${esc(r.endpoint)}</td><td>${esc(r.fetched_at)}</td><td>${esc(r.slot_or_block ?? '—')}</td></tr>`).join('');
  $('#ledger-table tbody').innerHTML = rows || '<tr><td colspan="7" class="muted-cell">No records.</td></tr>';
  const refusals = memo.provenance?.refusals ?? [];
  $('#refusals').hidden = refusals.length === 0;
  $('#refusal-list').innerHTML = refusals.map((r) => `<li>${esc(r.record_id)} — ${esc(r.reason)}</li>`).join('');
}

async function run(mint) {
  if (state.running) return;
  if (!mint || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) { toast('Enter a base58 Solana mint address.'); return; }
  state.running = true;
  $('#run-btn').disabled = true;
  $('#run-btn .run-label').textContent = 'Running…';
  $('#mint').value = mint;
  $$('.preset').forEach((b) => b.classList.toggle('is-on', b.dataset.preset === mint));
  renderTrace(true);
  $('#memo-body').innerHTML = '<div class="empty"><div class="empty-rule"></div><p class="empty-title">Agent running…</p><p class="empty-copy">Resolving identity, ranking pools, reading the mint account.</p><div class="empty-rule"></div></div>';
  try {
    const memo = await api(`/api/diligence?mint=${encodeURIComponent(mint)}`);
    state.memo = memo;
    indexLedger(memo);
    paintTrace(memo.trace);
    $('#memo-body').innerHTML = renderMemo(memo);
    $('#memo-stamp').textContent = `${memo.mode} · as of ${memo.as_of} · ${memo.metrics.filter((m) => !m.unavailable).length}/${memo.metrics.length} metrics sourced`;
    renderLedger(memo);
    $('#inspector-body').innerHTML = `<p class="inspector-empty">Memo ready. ${memo.provenance.record_count} records, ${memo.provenance.refusals.length} refusals. Select any cited number.</p>`;
    const first = memo.metrics.find((m) => !m.unavailable);
    if (first) selectRecord(first.record_id);
  } catch (error) {
    paintTrace([{ status: 'unavailable', label: 'Agent failed', detail: error.message }]);
    $('#memo-body').innerHTML = `<div class="empty"><p class="empty-title">Run failed.</p><p class="empty-copy">${esc(error.message)}</p></div>`;
  } finally {
    state.running = false;
    $('#run-btn').disabled = false;
    $('#run-btn .run-label').textContent = 'Run diligence';
  }
}

async function loadScout() {
  const body = $('#scout-table tbody');
  try {
    const scout = await api('/api/scout');
    if (!scout.candidates?.length) {
      body.innerHTML = `<tr><td colspan="9" class="muted-cell">Scout unavailable: ${esc(scout.reason || 'no pools')}</td></tr>`;
      return;
    }
    body.innerHTML = scout.candidates.map((c) => `
      <tr>
        <td class="num">${c.rank}</td>
        <td><span class="name">${esc(c.name)}</span><br><span class="micro">${esc(short(c.pool, 6, 4))}</span></td>
        <td><span class="dex">${esc(c.dex || '—')}</span></td>
        <td class="num">${c.age_hours == null ? '—' : num(c.age_hours, 1) + 'h'}</td>
        <td class="num">${usd(c.liquidity_usd)}</td>
        <td class="num">${usd(c.volume_24h_usd)}</td>
        <td class="num">${c.turnover == null ? '—' : num(c.turnover, 2) + '×'}</td>
        <td class="num">${c.buys} / ${c.sells}</td>
        <td><span class="score ${c.score >= 60 ? 'hot' : ''}">${num(c.score, 1)}</span></td>
      </tr>`).join('');
    $('#scout-note').textContent = `${scout.method} · as of ${scout.as_of}`;
  } catch (error) {
    body.innerHTML = `<tr><td colspan="9" class="muted-cell">Scout unavailable: ${esc(error.message)}</td></tr>`;
  }
}

// ---- wallet + receipts ----
function getProvider() {
  const w = window;
  if (w.phantom?.solana?.isPhantom) return { provider: w.phantom.solana, name: 'Phantom' };
  if (w.solflare?.isSolflare) return { provider: w.solflare, name: 'Solflare' };
  return null;
}

async function connectWallet() {
  const found = getProvider();
  if (!found) {
    $('#wallet-line').textContent = 'No injected wallet found. Install Phantom or Solflare, or use the demo signature tester.';
    return;
  }
  try {
    const resp = await found.provider.connect();
    const address = resp?.publicKey?.toString?.() ?? found.provider.publicKey?.toString?.();
    state.wallet = { address, provider: found.provider, name: found.name };
    $('#wallet-line').textContent = `${found.name} connected: ${short(address, 6, 6)}`;
    $('#sign-receipt').disabled = false;
  } catch (error) {
    $('#wallet-line').textContent = `Wallet connection rejected: ${error.message}`;
  }
}

function b64ToBytes(b64) { return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); }

async function signReceipt() {
  if (!state.memo || !state.wallet) return;
  const prep = await api('/api/policy/prepare', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mint: state.memo.token.mint, risk_profile: state.risk, memoSha256: state.memo.policy.memo_sha256, payer: state.wallet.address }),
  });
  let signature;
  const p = state.wallet.provider;
  try {
    if (p.signMessage) {
      const raw = await p.signMessage(new TextEncoder().encode(prep.message), 'utf8');
      signature = btoa(String.fromCharCode(...raw));
    } else if (p.request) {
      const raw = await p.request({ method: 'signMessage', params: { message: btoa(prep.message), display: 'utf8' } });
      signature = raw;
    }
    const verify = await api('/api/policy/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: state.wallet.address, message: prep.message, signature }),
    });
    const el = $('#receipt');
    el.hidden = false;
    el.innerHTML = `<span class="${verify.ok ? 'verified' : 'failed'}">${verify.ok ? 'SIGNATURE VERIFIED' : 'VERIFICATION FAILED'}</span>\n` +
      `wallet     ${esc(verify.address || state.wallet.address)}\n` +
      `profile    ${esc(prep.risk_profile)}\n` +
      `memo       ${esc(prep.memoSha256)}\n` +
      `message    ${esc(prep.message)}\n` +
      `signature  ${esc(signature)}\n` +
      `verified   ${esc(verify.verified_at || '—')}`;
  } catch (error) {
    toast(`Signing failed: ${error.message}`);
  }
}

async function demoSign() {
  if (!state.memo) { toast('Run a memo first.'); return; }
  const box = $('#demo-receipt');
  try {
    const demo = await api('/api/policy/demo-sign', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mint: state.memo.token.mint, risk_profile: state.risk }),
    });
    box.hidden = false;
    box.innerHTML = `<span class="${demo.verified ? 'verified' : 'failed'}">${demo.verified ? 'EPHEMERAL ED25519 VERIFIED' : 'VERIFICATION FAILED'}</span>\n` +
      `address    ${esc(demo.address)}\n` +
      `profile    ${esc(demo.risk_profile)}\n` +
      `memo       ${esc(demo.memoSha256)}\n` +
      `message    ${esc(demo.message)}\n` +
      `signature  ${esc(demo.signature.slice(0, 44))}…\n` +
      `tamper     <span class="${demo.tamper_rejected ? 'verified' : 'failed'}">${demo.tamper_rejected ? 'rejected (same signature, altered memo hash)' : 'UNEXPECTEDLY ACCEPTED'}</span>\n` +
      `note       ${esc(demo.note)}`;
  } catch (error) {
    toast(`Demo signing failed: ${error.message}`);
  }
}

// ---- wiring ----
$('#run-form').addEventListener('submit', (e) => { e.preventDefault(); run($('#mint').value.trim()); });
document.addEventListener('click', (e) => {
  const preset = e.target.closest('[data-preset]');
  if (preset) { run(preset.dataset.preset); return; }
  const record = e.target.closest('[data-record]');
  if (record) { selectRecord(record.dataset.record); return; }
  const risk = e.target.closest('[data-risk]');
  if (risk) {
    state.risk = risk.dataset.risk;
    $$('#risk-profiles button').forEach((b) => {
      const on = b === risk;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-checked', String(on));
    });
  }
});
$('#open-ledger').addEventListener('click', () => {
  const panel = $('#ledger-panel');
  panel.hidden = !panel.hidden;
  if (!panel.hidden) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('#connect-wallet').addEventListener('click', connectWallet);
$('#sign-receipt').addEventListener('click', signReceipt);
$('#demo-sign').addEventListener('click', demoSign);

checkHealth();
loadPresets();
loadScout();
renderTrace(false);
const first = new URLSearchParams(location.search).get('mint');
if (first) run(first);
