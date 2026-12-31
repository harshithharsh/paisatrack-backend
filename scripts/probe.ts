/**
 * Prints the SHAPE of INDmoney MCP responses (keys and value types, no amounts) so field
 * mapping can be checked without exposing portfolio values.
 * Usage: npx tsx scripts/probe.ts networth_snapshot
 *        npx tsx scripts/probe.ts networth_holdings asset_type=MF
 */
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db/pool.js';
import { OWNER_ID } from '../src/repositories/types.js';
import { PgRepository } from '../src/repositories/pgRepository.js';
import { IndmoneyMcpSource } from '../src/mcp/indmoneySource.js';

const [tool, ...kv] = process.argv.slice(2);
const args = Object.fromEntries(kv.map((p) => p.split('=')));
const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
const repo = new PgRepository(pool);
// The owner's INDmoney connection (the probe is a developer tool for the owner's account).
const source = new IndmoneyMcpSource(config, repo, repo.forUser(OWNER_ID), { useAccessToken: true });

function shape(v: unknown, depth = 0): unknown {
  if (depth > 6) return '…';
  if (Array.isArray(v)) return v.length ? [`${v.length} items`, shape(v[0], depth + 1)] : [];
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, depth + 1)]));
  if (typeof v === 'string') return /^[A-Z_]{2,12}$/.test(v) ? `"${v}"` : 'string';
  return v === null ? null : typeof v;
}

try {
  const payload = await source.callToolForProbe(tool, args);
  console.log(JSON.stringify(shape(payload), null, 1));
} finally {
  await pool.end();
}
