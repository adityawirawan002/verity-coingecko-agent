// Wallet-bound policy receipts.
//
// A receipt is an Ed25519 signature over the exact UTF-8 string
//   verity:policy:v1|<mint>|<risk_profile>|<timestamp>|<memo_sha256>
// Verification uses node:crypto only. Base58 is implemented locally so the
// whole project stays zero-dependency.
//
// The browser never sends a private key to the server. Phantom/Solflare sign
// the message locally and post { address, message, signature } for verification.
// A second helper builds an UNSIGNED Memo Program transaction for wallets that
// prefer an on-chain receipt; the server never signs or submits it.

import { createPublicKey, verify as cryptoVerify } from 'node:crypto';

export const POLICY_PREFIX = 'verity:policy:v1';
export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const RISK_PROFILES = ['conservative', 'balanced', 'aggressive'];

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B58_MAP = new Map([...B58].map((c, i) => [c, i]));

export function base58Decode(text) {
  if (typeof text !== 'string' || text.length === 0) throw new Error('base58 input must be a non-empty string');
  let zeros = 0;
  while (zeros < text.length && text[zeros] === '1') zeros += 1;
  let num = 0n;
  for (const char of text) {
    const digit = B58_MAP.get(char);
    if (digit === undefined) throw new Error(`invalid base58 character: ${char}`);
    num = num * 58n + BigInt(digit);
  }
  const bytes = [];
  while (num > 0n) { bytes.push(Number(num % 256n)); num /= 256n; }
  bytes.reverse();
  return Uint8Array.from([...new Array(zeros).fill(0), ...bytes]);
}

export function base58Encode(bytes) {
  const input = Uint8Array.from(bytes);
  let zeros = 0;
  while (zeros < input.length && input[zeros] === 0) zeros += 1;
  let num = 0n;
  for (const byte of input) num = num * 256n + BigInt(byte);
  let out = '';
  while (num > 0n) { out = B58[Number(num % 58n)] + out; num /= 58n; }
  return '1'.repeat(zeros) + out;
}

// Ed25519 SubjectPublicKeyInfo DER prefix; Solana addresses are raw 32-byte keys.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function publicKeyFromSolanaAddress(address) {
  const raw = base58Decode(address);
  if (raw.length !== 32) throw new Error('Solana address must decode to 32 bytes');
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(raw)]), format: 'der', type: 'spki' });
}

export function normalizeMint(mint) {
  return String(mint ?? '').trim();
}

export function policyMessage({ mint, riskProfile = 'balanced', timestamp, memoSha256 }) {
  const clean = normalizeMint(mint);
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(clean)) throw new Error('mint is not a valid base58 Solana address');
  if (!RISK_PROFILES.includes(riskProfile)) throw new Error(`risk_profile must be one of ${RISK_PROFILES.join(', ')}`);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(String(timestamp))) throw new Error('timestamp must be ISO-8601 UTC');
  if (!/^[0-9a-f]{64}$/.test(String(memoSha256))) throw new Error('memo_sha256 must be 64 lowercase hex characters');
  return `${POLICY_PREFIX}|${clean}|${riskProfile}|${timestamp}|${memoSha256}`;
}

export function parsePolicyMessage(message) {
  const parts = String(message ?? '').split('|');
  if (parts.length !== 5 || parts[0] !== POLICY_PREFIX) throw new Error('message is not a verity policy receipt');
  const [, mint, risk_profile, timestamp, memo_sha256] = parts;
  policyMessage({ mint, riskProfile: risk_profile, timestamp, memoSha256: memo_sha256 });
  return { prefix: parts[0], mint, risk_profile, timestamp, memo_sha256 };
}

export function verifyPolicyReceipt({ address, message, signature }) {
  try {
    const parsed = parsePolicyMessage(message);
    const sig = base58Decode(String(signature ?? ''));
    if (sig.length !== 64) return { ok: false, error: 'signature must decode to 64 bytes', parsed };
    const key = publicKeyFromSolanaAddress(String(address ?? ''));
    const ok = cryptoVerify(null, Buffer.from(message, 'utf8'), key, Buffer.from(sig));
    return ok ? { ok: true, parsed, address } : { ok: false, error: 'signature does not match address and message', parsed };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

// --- Browser-facing unsigned Memo transaction ------------------------------
// Solana message format v0 (legacy): header, compact-u16 account count, keys,
// recent blockhash, compact-u16 instruction count, instructions.

function compactU16(n) {
  const out = [];
  let value = n;
  for (;;) {
    const byte = value & 0x7f;
    value >>= 7;
    if (value === 0) { out.push(byte); break; }
    out.push(byte | 0x80);
  }
  return Buffer.from(out);
}

export function buildMemoTransaction({ payer, memo, recentBlockhash }) {
  const payerBytes = base58Decode(payer);
  if (payerBytes.length !== 32) throw new Error('payer must be a 32-byte Solana address');
  const blockhashBytes = base58Decode(recentBlockhash);
  if (blockhashBytes.length !== 32) throw new Error('recentBlockhash must be 32 bytes');
  const memoBytes = Buffer.from(String(memo), 'utf8');
  if (memoBytes.length === 0 || memoBytes.length > 566) throw new Error('memo must be 1..566 UTF-8 bytes');
  const programBytes = base58Decode(MEMO_PROGRAM_ID);

  const header = Buffer.from([1, 0, 1]); // 1 signer, 0 readonly signed, 1 readonly unsigned
  const keys = Buffer.concat([payerBytes, programBytes]);
  const instruction = Buffer.concat([
    Buffer.from([1]), // program id index (keys[1] = memo program)
    compactU16(1),
    Buffer.from([0]), // payer account index
    compactU16(memoBytes.length),
    memoBytes,
  ]);
  const message = Buffer.concat([
    header,
    compactU16(2),
    keys,
    blockhashBytes,
    compactU16(1),
    instruction,
  ]);
  return {
    encoding: 'base64',
    transaction: message.toString('base64'),
    format: 'legacy-message-unsigned',
    memo,
    program_id: MEMO_PROGRAM_ID,
    payer,
    recent_blockhash: recentBlockhash,
    note: 'Unsigned message only. A wallet must sign and submit; Verity never holds keys.',
  };
}
