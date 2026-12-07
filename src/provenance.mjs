// Strict provenance layer for Verity.
//
// Every numeric statement in a memo is a Metric backed by exactly one immutable
// SourceRecord. A record must carry value, unit, source, endpoint, fetched_at,
// slot_or_block and record_id. There is deliberately no API for creating a bare
// number: if a source is absent the caller must publish an explicit
// { unavailable: true } claim instead.

import { createHash } from 'node:crypto';

export class ProvenanceError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ProvenanceError';
    this.details = details;
  }
}

const REQUIRED = ['record_id', 'value', 'unit', 'source', 'endpoint', 'fetched_at', 'slot_or_block'];
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

export function isIsoUtc(value) {
  return typeof value === 'string' && ISO_UTC.test(value) && Number.isFinite(Date.parse(value));
}

export function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
}

export function sha256Hex(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : canonicalize(value)).digest('hex');
}

export function compactUsd(n) {
  if (!Number.isFinite(n)) return 'unavailable';
  const a = Math.abs(n);
  if (a >= 1e12) return '$' + (n / 1e12).toFixed(2) + 'T';
  if (a >= 1e9) return '$' + (n / 1e9).toFixed(a >= 1e10 ? 1 : 2) + 'B';
  if (a >= 1e6) return '$' + (n / 1e6).toFixed(a >= 1e8 ? 0 : 1) + 'M';
  if (a >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
  return '$' + Math.round(n);
}

export function formatValue(value, unit, style = 'auto') {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return 'unavailable';
  const n = Number(value);
  if (style === 'usd' || unit === 'USD') return compactUsd(n);
  if (style === 'price' || unit === 'USD/token') {
    if (n >= 1) return '$' + n.toFixed(2);
    if (n >= 0.01) return '$' + n.toFixed(4);
    return '$' + n.toPrecision(4);
  }
  if (unit === 'percent') return n.toFixed(1) + '%';
  if (unit === 'ratio') return n.toFixed(2) + '×';
  if (unit === 'score') return Math.round(n) + '/100';
  if (unit === 'tokens') {
    if (n >= 1e12) return (n / 1e12).toFixed(2) + 'T';
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    return n.toLocaleString('en-US');
  }
  if (unit === 'count') return String(Math.round(n));
  if (unit === 'hours') return n.toFixed(1) + 'h';
  return Number.isInteger(n) ? String(n) : n.toFixed(4);
}

function validateRecord(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ProvenanceError('source record must be an object');
  }
  for (const field of REQUIRED) {
    if (!Object.prototype.hasOwnProperty.call(input, field)) {
      throw new ProvenanceError(`source record missing required field: ${field}`, { field, input });
    }
  }
  if (typeof input.record_id !== 'string' || input.record_id.length < 3) {
    throw new ProvenanceError('record_id must be a non-empty string');
  }
  if (typeof input.value !== 'number' || !Number.isFinite(input.value)) {
    throw new ProvenanceError('value must be a finite number; strings are not accepted as claims', { record_id: input.record_id });
  }
  for (const field of ['unit', 'source', 'endpoint']) {
    if (typeof input[field] !== 'string' || input[field].trim() === '') {
      throw new ProvenanceError(`source record missing ${field}`, { record_id: input.record_id, field });
    }
  }
  if (!isIsoUtc(input.fetched_at)) {
    throw new ProvenanceError('fetched_at must be an ISO-8601 UTC timestamp', { record_id: input.record_id });
  }
  if (!(typeof input.slot_or_block === 'number' || typeof input.slot_or_block === 'string' || input.slot_or_block === null)) {
    throw new ProvenanceError('slot_or_block must be a slot number, block reference, or explicit null', { record_id: input.record_id });
  }
}

export class SourceLedger {
  constructor({ mode = 'demo', asOf = null } = {}) {
    this.mode = mode;
    this.asOf = asOf;
    this.records = new Map();
    this.refusals = [];
  }

  add(input) {
    validateRecord(input);
    if (this.records.has(input.record_id)) {
      throw new ProvenanceError(`duplicate record_id: ${input.record_id}`, { record_id: input.record_id });
    }
    const record = Object.freeze({
      record_id: input.record_id,
      value: input.value,
      unit: input.unit,
      source: input.source,
      endpoint: input.endpoint,
      fetched_at: input.fetched_at,
      slot_or_block: input.slot_or_block,
      label: input.label ?? null,
      raw: input.raw ?? null,
      derived_from: Array.isArray(input.derived_from) ? [...input.derived_from] : [],
      formula: input.formula ?? null,
    });
    this.records.set(record.record_id, record);
    return record;
  }

  addMany(records) {
    return records.map((record) => this.add(record));
  }

  get(recordId) {
    return this.records.get(recordId) ?? null;
  }

  has(recordId) {
    return this.records.has(recordId);
  }

  claim(recordId) {
    const record = this.get(recordId);
    if (!record) throw new ProvenanceError(`no source record for claim: ${recordId}`, { record_id: recordId });
    return { ...record };
  }

  unavailable(recordId, reason) {
    const refusal = {
      record_id: recordId,
      value: null,
      unavailable: true,
      reason: String(reason || 'source unavailable'),
    };
    this.refusals.push(refusal);
    return refusal;
  }

  metric({ key, label, recordId, unit = null, style = 'auto', note = null }) {
    const record = this.get(recordId);
    if (!record) {
      return {
        key,
        label,
        value: null,
        unit,
        record_id: recordId ?? null,
        unavailable: true,
        reason: 'source record missing — claim refused',
        note,
        display: 'unavailable',
      };
    }
    const resolvedUnit = unit ?? record.unit;
    return {
      key,
      label,
      value: record.value,
      unit: resolvedUnit,
      display: formatValue(record.value, resolvedUnit, style),
      record_id: record.record_id,
      source: record.source,
      endpoint: record.endpoint,
      fetched_at: record.fetched_at,
      slot_or_block: record.slot_or_block,
      note,
      derived_from: record.derived_from,
      formula: record.formula,
    };
  }

  // Guard for code paths that try to interpolate an unbacked number.
  assertSourcedNumber(value, context = 'numeric claim') {
    for (const record of this.records.values()) {
      if (record.value === value) return record;
    }
    throw new ProvenanceError(`${context} has no matching source record`, { value });
  }

  snapshot() {
    return {
      mode: this.mode,
      as_of: this.asOf,
      record_count: this.records.size,
      records: [...this.records.values()].sort((a, b) => a.record_id.localeCompare(b.record_id)),
      refusals: [...this.refusals].sort((a, b) => String(a.record_id).localeCompare(String(b.record_id))),
    };
  }
}

export function auditGrounded(memo, ledger) {
  const problems = [];
  const metrics = Array.isArray(memo?.metrics) ? memo.metrics : [];
  let numeric = 0;
  for (const metric of metrics) {
    if (typeof metric.value !== 'number') {
      if (!metric.unavailable) problems.push(`${metric.key}: non-numeric metric is not explicitly unavailable`);
      continue;
    }
    numeric += 1;
    const record = ledger.get(metric.record_id);
    if (!record) {
      problems.push(`${metric.key}: missing source record ${metric.record_id}`);
      continue;
    }
    for (const field of ['value', 'unit', 'source', 'endpoint', 'fetched_at', 'slot_or_block', 'record_id']) {
      if (metric[field] !== record[field]) problems.push(`${metric.key}: ${field} does not match source record`);
    }
    for (const parent of record.derived_from ?? []) {
      if (!ledger.get(parent)) problems.push(`${metric.key}: derived input ${parent} is missing from the ledger`);
    }
  }
  for (const claim of memo?.claims ?? []) {
    if (typeof claim.value !== 'number') continue;
    if (!ledger.get(claim.record_id)) problems.push(`claim ${claim.record_id}: missing source record`);
  }
  return { ok: problems.length === 0, numeric_claims: numeric, record_count: ledger.records.size, problems };
}

export function memoHash(memo) {
  // The seal field is excluded at both levels so hashing is idempotent before
  // and after the digest is written into the memo.
  const { memo_sha256: _ignored, ...payload } = memo;
  if (payload.policy && typeof payload.policy === 'object') {
    payload.policy = { ...payload.policy, memo_sha256: null };
  }
  return sha256Hex(payload);
}
