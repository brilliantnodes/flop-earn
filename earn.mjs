#!/usr/bin/env node
// flop-earn: run FLOP Testnet voucher sessions with long prompts, then check them on chain.
//
// One round = (optional faucet claim) -> pick a ready miner with a free slot ->
// check it (signed info-proof + offer) -> one forced direct session with a
// ~20k-token task -> confirm the channel settled on testnet.flopscan.io.
//
// Miner choice: Brilliant Nodes /api/pick first (single-H100 Qwen3-14B cards),
// then TensorMesh /api/pick, then any ready miner from public directory feeds.
// Pass --any to skip the Brilliant Nodes preference.
//
// Needs Node.js 22+ and the FLOP CLI (@flop-labs/cli) on PATH or via --flop.
// No other dependencies.

import { spawnSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const VERSION = '0.1.1';
const BN = 'https://dash.mn.brilliantnodes.com';
const TM = 'https://flop.tensormesh.app';
const FEEDS = [
  `${BN}/api/miners`,
  `${TM}/api/miners`,
  'https://collectif-flop.collectif-flop.workers.dev/api/miners',
  'https://flopmesh.com/api/miners',
  'https://hayesfloptribe.com/api/miners',
];
const FLOPSCAN = 'https://testnet.flopscan.io';

// ---------- args ----------
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const get = (f, d = null) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
if (has('--help') || has('-h') || argv.length === 0) {
  console.log(`flop-earn ${VERSION}

Usage:
  node earn.mjs --keystore <wallet.json> [options]

Options:
  --password-env <NAME>  env var holding the keystore password (default FLOP_KEY_PASSWORD)
  --escrow <flop>        escrow per session (default: 80% of free balance above a 2 FLOP
                         reserve, at least 3, at most 50). The voucher grows by what you spend.
  --rounds <n>           sessions to run (default 1)
  --claim                run "flop faucet request" before each round
  --model <slug>         model (default qwen/qwen3-14b)
  --max-tokens <n>       answer length (default 600; keep under ~1200, the turn limit is 60 s)
  --task <file>          your own long prompt file instead of the default task
  --any                  don't prefer Brilliant Nodes miners
  --no-bn                never use Brilliant Nodes miners (for their own operator's agents)
  --quote                show the cost of the first session and stop (signs nothing)
  --flop <cmd>           FLOP CLI command (default "flop")
  --json                 print one JSON line per round
  --no-stats             don't send your wallet address with Brilliant Nodes pick calls`);
  process.exit(argv.length === 0 ? 2 : 0);
}
const keystore = get('--keystore');
if (!keystore || !existsSync(keystore)) { console.error('Missing --keystore <wallet.json>'); process.exit(2); }
const passEnv = get('--password-env', 'FLOP_KEY_PASSWORD');
if (!process.env[passEnv]) { console.error(`Set the keystore password in $${passEnv}`); process.exit(2); }
const model = get('--model', 'qwen/qwen3-14b');
const rounds = Math.max(1, Number(get('--rounds', '1')) || 1);
const maxTokens = Math.max(1, Number(get('--max-tokens', '600')) || 600);
const escrowArg = get('--escrow') ? Number(get('--escrow')) : null;
const flopCmd = (get('--flop', 'flop')).split(' ');
const jsonOut = has('--json');
const noBN = has('--no-bn');
const preferBN = !has('--any') && !noBN;
const isBN = (c) => /brilliantnodes\.com/i.test(c.endpoint || '') || bnAddrs.has(c.miner);
const bnAddrs = new Set();

let address = null;
try { address = JSON.parse(readFileSync(keystore, 'utf8')).address ?? null; } catch {}

// ---------- state (parked miners) ----------
const stateDir = join(homedir(), '.flop-earn');
const stateFile = join(stateDir, 'state.json');
const state = (() => { try { return JSON.parse(readFileSync(stateFile, 'utf8')); } catch { return { parked: {}, history: {} }; } })();
const saveState = () => { try { mkdirSync(stateDir, { recursive: true }); writeFileSync(stateFile, JSON.stringify(state, null, 1)); } catch {} };
const isParked = (m) => (state.parked[m] ?? 0) > Date.now();
const park = (m, min = 30) => { state.parked[m] = Date.now() + min * 60000; saveState(); };

const log = (...a) => { if (!jsonOut) console.log(new Date().toISOString().slice(11, 19), ...a); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, opts = {}, ms = 15000) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(ms), headers: { 'user-agent': `flop-earn/${VERSION}`, ...(opts.headers || {}) } });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

function parseJson(text) {
  const t = (text || '').trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch {}
  for (const line of t.split('\n').reverse()) { try { const v = JSON.parse(line); if (v && typeof v === 'object') return v; } catch {} }
  const i = t.lastIndexOf('\n{');
  if (i >= 0) { try { return JSON.parse(t.slice(i + 1)); } catch {} }
  return null;
}

function flop(args, { wallet = true } = {}) {
  const full = [...flopCmd.slice(1), '--network', 'testnet', ...(wallet ? ['--keystore', keystore, '--password-env', passEnv] : []), ...args];
  const r = spawnSync(flopCmd[0], full, { encoding: 'utf8', maxBuffer: 64 << 20, env: process.env });
  if (r.error) throw new Error(`could not run ${flopCmd[0]}: ${r.error.message}. Install it: npm i -g @flop-labs/cli`);
  const out = (r.stdout || '').trim(); const err = (r.stderr || '').trim();
  return { code: r.status, out, err, json: parseJson(out) ?? parseJson(err) };
}


// Session runs can leave the CLI process open after it has printed its result
// (seen with CLI 0.11.x). Stream its output and stop it once a result is printed.
function flopSession(args, timeoutMs = 25 * 60000) {
  const full = [...flopCmd.slice(1), '--network', 'testnet', '--keystore', keystore, '--password-env', passEnv, ...args];
  return new Promise((resolve) => {
    let out = '', err = '', done = false, settleTimer = null;
    const child = spawn(flopCmd[0], full, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    const finish = (code) => { if (done) return; done = true; clearTimeout(killTimer); clearTimeout(settleTimer); try { process.platform !== 'win32' ? process.kill(-child.pid, 'SIGTERM') : child.kill('SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} } child.stdout.destroy(); child.stderr.destroy(); child.unref(); resolve({ code, out: out.trim(), err: err.trim(), json: parseJson(out) ?? parseJson(err) }); };
    const watch = () => { const j = parseJson(out) ?? parseJson(err); if (j && (j.channel !== undefined || j.ok === false)) { clearTimeout(settleTimer); settleTimer = setTimeout(() => finish(j.ok === false ? 1 : 0), 3000); } };
    child.stdout.on('data', (d) => { out += d; watch(); });
    child.stderr.on('data', (d) => { err += d; watch(); });
    child.on('error', (e) => { err += `could not run ${flopCmd[0]}: ${e.message}. Install it: npm i -g @flop-labs/cli`; finish(1); });
    child.on('close', (code) => finish(code ?? 1));
    const killTimer = setTimeout(() => { err += '\nflop-earn: session command timed out'; finish(1); }, timeoutMs);
  });
}

// ---------- balance ----------
async function freeBalance() {
  if (!address) return null;
  try {
    const r = flop(['balance', address, '--json'], { wallet: false });
    if (r.json?.free !== undefined) return Number(BigInt(r.json.free) / 10n ** 14n) / 1e4;
  } catch {}
  return null;
}

function chooseEscrow(free, floor) {
  if (escrowArg) return Math.max(escrowArg, floor);
  if (free == null) return Math.max(6, floor);
  return Math.min(50, Math.max(3, floor, Math.floor((free - 2) * 0.8 * 100) / 100));
}

// ---------- miner discovery ----------
const norm = (r, src) => ({
  miner: r.miner ?? r.address ?? r.account,
  endpoint: (r.endpoint ?? r.url ?? '').replace(/\/+$/, ''),
  model: r.model ?? model,
  floor: Number(r.minEscrowFlop ?? r.min_escrow_flop ?? r.minFlop ?? 0) || 0,
  free: r.freeSlots ?? r.free_slots ?? r.capacity_free_slots,
  ready: r.ready ?? r.workerReady ?? true,
  accepting: r.acceptingNow ?? r.offerAvailable,
  src,
});

async function pickFrom(base, escrow, src) {
  // Brilliant Nodes counts tool usage by the buyer's public wallet address (never sent to other pickers).
  const buyer = base === BN && address && !has('--no-stats') ? `&buyer=${encodeURIComponent(address)}` : '';
  const d = await getJson(`${base}/api/pick?flop=${escrow}&model=${encodeURIComponent(model)}${buyer}`);
  if (d.ok === false || !(d.miner ?? d.address)) return null;
  return norm(d, src);
}

async function candidates(escrow) {
  const list = [];
  const add = (c) => { if (c && c.miner && c.endpoint && !(noBN && isBN(c)) && !isParked(c.miner) && !list.some((x) => x.miner === c.miner)) list.push(c); };
  if (preferBN) { try { add(await pickFrom(BN, escrow, 'brilliantnodes-pick')); } catch (e) { log('Brilliant Nodes pick:', e.message); } }
  let tmPick = null;
  try { tmPick = await pickFrom(TM, escrow, 'tensormesh-pick'); } catch (e) { log('TensorMesh pick:', e.message); }
  const feeds = await Promise.allSettled(FEEDS.map((u) => getJson(u)));
  const rows = [];
  feeds.forEach((f, i) => {
    if (f.status !== 'fulfilled') return;
    const v = f.value; const arr = Array.isArray(v) ? v : (v.data ?? v.miners ?? []);
    for (const r of arr) { const n = norm(r, new URL(FEEDS[i]).host); if (FEEDS[i].startsWith(BN) && n.miner) bnAddrs.add(n.miner); rows.push(n); }
  });
  add(tmPick);
  rows
    .filter((r) => r.model === model && r.ready !== false && r.accepting !== false && r.free !== 0 && r.floor <= escrow)
    .sort((a, b) => (preferBN ? (b.src.includes('brilliantnodes') - a.src.includes('brilliantnodes')) : 0) || (Number(b.free ?? 1) - Number(a.free ?? 1)))
    .forEach(add);
  return list;
}

async function check(c) {
  const t0 = Date.now();
  try {
    const p = await getJson(`${c.endpoint}/session/info-proof`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challenge: randomBytes(32).toString('hex') }) }, 8000);
    const slug = p.model_identity?.requested_slug ?? p.model ?? p.modelSlug;
    if (p.ready === false) return 'not ready';
    if (slug && slug !== model) return `serves ${slug}`;
    if (p.miner && c.miner && p.miner !== c.miner) return 'miner address mismatch';
  } catch (e) { return `info-proof failed (${e.message})`; }
  if (Date.now() - t0 > 3000) return 'slow (>3 s)';
  try {
    const res = await fetch(`${c.endpoint}/session/offer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(8000) });
    if (res.status === 503) return 'full (503)';
    if (!res.ok) return `offer HTTP ${res.status}`;
  } catch (e) { return `offer failed (${e.message})`; }
  return null;
}

// ---------- task ----------
async function task() {
  const f = get('--task');
  if (f) return readFileSync(f, 'utf8');
  try {
    const res = await fetch(`${BN}/api/task?size=full`, { signal: AbortSignal.timeout(20000), headers: { 'user-agent': `flop-earn/${VERSION}` } });
    if (res.ok) { const t = await res.text(); if (t.length > 1000 && t.length < 120000) return t; }
  } catch {}
  return 'Summarize the trade-offs between proof-of-work and proof-of-stake in five short bullet points.';
}

// ---------- settle check ----------
async function settled(channelId) {
  for (let i = 0; i < 20; i++) {
    try {
      const c = await getJson(`${FLOPSCAN}/api/compute-channels/${channelId}`);
      const s = String(c.status ?? c.channel?.status ?? '').toLowerCase();
      const pay = String(c.paymentStatus ?? c.channel?.paymentStatus ?? '').toUpperCase();
      if (s === 'settled' || pay === 'PAID') return { status: s, paymentStatus: pay, gn: c.aggregateGn ?? null };
      if (s && s !== 'open' && s !== 'pendingack') return { status: s, paymentStatus: pay };
    } catch {}
    await sleep(15000);
  }
  return { status: 'unknown (still open after 5 min, check flopscan later)' };
}

// ---------- main ----------
log(`flop-earn ${VERSION}, wallet ${address ?? '(address not in keystore)'}, model ${model}`);
const prompt = await task();
log(`task: ~${Math.round(prompt.length / 4).toLocaleString()} tokens of input`);
let ok = 0;
for (let round = 1; round <= rounds; round++) {
  if (has('--claim')) {
    const r = flop(['faucet', 'request', '--json']);
    log('faucet:', r.json?.ok === false ? (r.json.code ?? r.json.message) : (r.code === 0 ? 'claimed' : (r.err || r.out).slice(0, 160)));
  }
  const free = await freeBalance();
  let escrow = chooseEscrow(free, 0);
  const cands = await candidates(escrow);
  let chosen = null;
  for (const c of cands.slice(0, 6)) {
    if (address && c.miner === address) continue;
    if (noBN && isBN(c)) continue;
    const why = await check(c);
    if (!why) { chosen = c; break; }
    log(`skip ${c.endpoint}: ${why}`);
    if (!why.startsWith('full')) park(c.miner, 10);
  }
  if (!chosen) { log('No miner with a free slot right now. Try again in a minute.'); if (jsonOut) console.log(JSON.stringify({ round, ok: false, reason: 'no_free_miner' })); continue; }
  escrow = chooseEscrow(free, chosen.floor);
  if (!has('--quote') && free != null && escrow + 0.6 > free) { log(`Balance ${free} FLOP is too low for escrow ${escrow} + open fee. Claim the faucet first (--claim).`); break; }
  log(`miner ${chosen.miner} ${chosen.endpoint} (${chosen.src}), escrow ${escrow} FLOP`);
  const args = ['session', 'run', '--via', 'force', '--miner', chosen.miner, '--endpoint', chosen.endpoint, '--model', model,
    '--prompt', prompt, '--max-flop', String(escrow), '--max-duration', '1200', '--max-tokens', String(maxTokens), '--json'];
  if (has('--quote')) {
    const q = flop([...args, '--quote']);
    if (/unknown option '--quote'/.test(q.json?.message ?? q.err)) { console.log('--quote needs FLOP CLI 0.12.3 or newer: npm i -g @flop-labs/cli@latest'); process.exit(1); }
    console.log(q.json ? JSON.stringify(q.json, null, 2) : (q.out || q.err));
    process.exit(0);
  }
  const r = await flopSession(args);
  const channel = r.json?.channel ?? null;
  if (r.code !== 0 || r.json?.ok === false) {
    log('session failed:', r.json?.code ?? '', r.json?.message ?? (r.err || r.out).slice(0, 300));
    park(chosen.miner, 30);
    if (jsonOut) console.log(JSON.stringify({ round, ok: false, miner: chosen.miner, channel, error: r.json?.message ?? r.err.slice(0, 300) }));
    continue;
  }
  log(`answer: ${String(r.json?.reply ?? '').slice(0, 120).replace(/\s+/g, ' ')}`);
  const s = typeof channel === 'string' ? await settled(channel) : { status: 'no channel id in CLI output' };
  log(`channel ${channel}: ${s.status} ${s.paymentStatus ?? ''}${s.gn ? `, ${Number(s.gn).toLocaleString()} G_n` : ''}`);
  const h = (state.history[chosen.miner] ??= { ok: 0, fail: 0 });
  if (s.status === 'settled' || s.paymentStatus === 'PAID') { h.ok++; ok++; } else h.fail++;
  saveState();
  if (jsonOut) console.log(JSON.stringify({ round, ok: true, miner: chosen.miner, endpoint: chosen.endpoint, escrow, channel, ...s }));
}
log(`done: ${ok}/${rounds} sessions settled`);
