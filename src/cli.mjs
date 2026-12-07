// `npm run memo -- <mint>` prints one deterministic memo and its SHA-256.
import { runDiligence, serializeMemo } from './agent.mjs';
import { resolveMode } from './coingecko.mjs';

const mode = resolveMode(process.env);
const mint = process.argv[2] || 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const { memo, ledger } = await runDiligence({ mint, mode });
process.stdout.write(serializeMemo(memo));
process.stderr.write(`memo_sha256=${memo.policy.memo_sha256} records=${ledger.records.size} audit=${memo.audit.ok ? 'ok' : 'FAILED'}\n`);
