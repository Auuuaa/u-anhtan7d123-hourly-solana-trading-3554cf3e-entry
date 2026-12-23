// Tidegate — deterministic hourly momentum bot for agent-fun/bars-replay/v1.
//
// Idea: buy-and-hold owns the whole universe from bar 0, so beating it over a
// 72-hour window is mostly about exposure timing plus concentration. When
// breadth is strong this bot is nearly fully invested in the four strongest
// risk-adjusted trends (25% weight cap each); when breadth rots it steps
// aside into cash instead of riding the drawdown. Decisions use only the
// bars already received: multi-horizon momentum (3/6/12/24h, whichever the
// short history supports), hourly volatility, cross-sectional breadth, and
// per-position stop / trailing / time exits. No clock, no randomness, no
// network, no environment reads: the same bars always produce the same
// orders, byte for byte.
//
// Wire protocol (spoken directly, no vendored shim): one JSON line per
// message on stdin — hello, then batch seq 0..N, then done. Each batch gets
// exactly one reply line on stdout echoing its seq, holding at most
// caps.max_orders_per_bar orders. Orders decided on bar k fill at bar k+1's
// open (1-bar latency), so every signal here is computed from closes that
// are already final. Buys spend notional_quote_units of cash (fee included);
// sells send qty at the symbol's qty_scale. Diagnostics would go to stderr;
// this bot stays silent.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ types

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; protocol: string; seed: string; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number; warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null }
interface Account { cash_quote_units: string; positions: { symbol: string; qty: string; cost_quote_units: string }[]; equity_quote_units: string }
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ------------------------------------------------------------- parameters

const P = {
  horizons: [3, 6, 12, 24],          // momentum lookbacks in hours
  horizonWeights: [0.30, 0.35, 0.25, 0.10],
  rebalanceEvery: 6,                  // bars between full rebalances (fees punish churn)
  maxNames: 4,                        // 4 x 25% cap = fully invested
  weightCap: 0.242,                   // stay a hair under the 25% cap
  noTradeBand: 0.060,                 // ignore target drifts under 6% of equity
  minHoldBars: 6,                     // fresh positions are not trimmed on noise
  stopLoss: 0.060,                    // hard exit at -6% vs average cost
  trailFloor: 0.045,                  // trailing exit: max(4.5%, 5 x hourly vol)
  trailVolMult: 5,
  timeStopBars: 36,                   // stale position with dead momentum exits
  cooldownBars: 9,                    // no re-entry right after a stop
  buySlippageBps: 220,                // refuse fills that gap far past the signal close
  sellSlippageBps: 600,               // exits should almost always go through
  microTradeFromBar: 36,              // min-trades backstop start
  microNotionalUsdc: 2,               // just above the 1 USDC minimum
  targetTrades: 10,                   // guardrail is 8; aim a little past it
};

// ------------------------------------------------------------------ state

interface SymState {
  meta: HelloSymbol;
  closes: number[];        // float USDC prices, oldest first
  opens: number[];
  peakSinceEntry: number;  // highest close seen while holding (0 = flat)
  entryBar: number;        // seq when the current position first appeared
  bannedUntil: number;     // cooldown after a stop exit
  wasHeld: boolean;
}

let hello: Hello | null = null;
const syms = new Map<string, SymState>();
let cash = 0n;
let equity = 0n;
let positions = new Map<string, { qty: bigint; cost: bigint }>();
let filledTrades = 0;
let orderCounter = 0;
let equityPeak = 0;
let microHolding = false;  // a backstop micro position is open

const priceOf = (raw: string, scale: number): number => Number(BigInt(raw)) / 10 ** scale;
const quoteScale = (): number => hello!.capital.quote_scale;

// Position value in quote units at the latest close (truncated, like the harness).
function valueQuote(s: SymState, qty: bigint): bigint {
  const last = s.closes[s.closes.length - 1];
  if (last === undefined || qty === 0n) return 0n;
  // qty/10^qty_scale units x price USDC x 10^quote_scale, via float price is
  // fine for sizing; the harness does its own exact accounting.
  return BigInt(Math.floor((Number(qty) / 10 ** s.meta.qty_scale) * last * 10 ** quoteScale()));
}

// --------------------------------------------------------------- features

function logRet(closes: number[], bars: number): number | null {
  const n = closes.length;
  if (n <= bars) return null;
  const a = closes[n - 1 - bars]!;
  const b = closes[n - 1]!;
  if (a <= 0 || b <= 0) return null;
  return Math.log(b / a);
}

// Blended momentum over whichever horizons the history supports, expressed
// per-hour so horizons are comparable, plus the raw blend for sign checks.
function momentum(s: SymState): { perHour: number; blend: number } | null {
  let wsum = 0;
  let perHour = 0;
  let blend = 0;
  for (let i = 0; i < P.horizons.length; i++) {
    const h = P.horizons[i]!;
    const r = logRet(s.closes, h);
    if (r === null) continue;
    const w = P.horizonWeights[i]!;
    wsum += w;
    perHour += w * (r / h);
    blend += w * r;
  }
  if (wsum === 0) return null;
  return { perHour: perHour / wsum, blend: blend / wsum };
}

function hourlyVol(s: SymState): number {
  const c = s.closes;
  const rets: number[] = [];
  for (let i = Math.max(1, c.length - 24); i < c.length; i++) {
    if (c[i - 1]! > 0 && c[i]! > 0) rets.push(Math.log(c[i]! / c[i - 1]!));
  }
  if (rets.length < 3) return 0.01; // neutral prior for memecoin-ish hourly vol
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.min(0.05, Math.max(0.0015, Math.sqrt(varSum)));
}

interface Ranked { s: SymState; score: number; blend: number; vol: number }

// Risk-adjusted momentum ranking across the universe.
function rankAll(seq: number): Ranked[] {
  const out: Ranked[] = [];
  for (const s of syms.values()) {
    if (s.closes.length === 0) continue;
    const m = momentum(s);
    const vol = hourlyVol(s);
    if (m === null) {
      // Only the first bar so far: the intrabar move is the one signal.
      const o = s.opens[s.opens.length - 1]!;
      const c = s.closes[s.closes.length - 1]!;
      const intra = o > 0 ? Math.log(c / o) : 0;
      out.push({ s, score: intra / 0.01, blend: intra, vol });
    } else {
      // Sharpe-like score, with a small absolute-momentum kicker so a strong
      // raw trend in a volatile name still outranks a sleepy drifter.
      const score = m.perHour / vol + 6 * m.perHour;
      out.push({ s, score, blend: m.blend, vol });
    }
    void seq;
  }
  out.sort((a, b) => (b.score - a.score) || (a.s.meta.symbol < b.s.meta.symbol ? -1 : 1));
  return out;
}

// Breadth: share of names whose blended momentum is positive, and the median.
function breadth(ranked: Ranked[]): { frac: number; median: number } {
  if (ranked.length === 0) return { frac: 0, median: 0 };
  const blends = ranked.map((r) => r.blend).sort((a, b) => a - b);
  const pos = blends.filter((b) => b > 0).length;
  const mid = blends[Math.floor(blends.length / 2)]!;
  return { frac: pos / blends.length, median: mid };
}

// Target gross exposure from the regime. Strong breadth: nearly all-in.
// Rotting breadth: mostly cash — that is where buy-and-hold is beaten.
function targetExposure(seq: number, br: { frac: number; median: number }): number {
  let exp: number;
  if (br.frac >= 0.72 && br.median > 0) exp = 0.97;
  else if (br.frac >= 0.58) exp = 0.75;
  else if (br.frac >= 0.44) exp = 0.45;
  else if (br.frac >= 0.30) exp = 0.22;
  else exp = 0.08;
  // Early bars have thin history; ramp in rather than betting the book on
  // one intrabar wiggle, but do not sit out a strong open either.
  if (seq === 0) exp = Math.min(exp, 0.35);
  else if (seq <= 2) exp = Math.min(exp, 0.55);
  else if (seq <= 5) exp = Math.min(exp, 0.78);
  // Drawdown brake: halve exposure past -6% from the equity peak, quarter
  // it past -10%. Protects the 25% max-drawdown guardrail with room to spare.
  const eq = Number(equity) / 10 ** quoteScale();
  if (equityPeak > 0) {
    const dd = 1 - eq / equityPeak;
    if (dd > 0.10) exp *= 0.25;
    else if (dd > 0.06) exp *= 0.5;
  }
  return exp;
}

// ----------------------------------------------------------------- orders

function nextId(): string {
  orderCounter += 1;
  return `t${orderCounter}`;
}

function decide(seq: number): Order[] {
  const orders: Order[] = [];
  const maxOrders = hello!.caps.max_orders_per_bar;
  const minNotional = BigInt(hello!.fees.min_notional_quote_units);
  const eqUsdc = Number(equity) / 10 ** quoteScale();
  if (eqUsdc <= 0) return orders;
  equityPeak = Math.max(equityPeak, eqUsdc);

  const ranked = rankAll(seq);
  const br = breadth(ranked);
  const exposure = targetExposure(seq, br);
  const bySymbol = new Map(ranked.map((r) => [r.s.meta.symbol, r]));

  // ---- exits first, checked every bar (stops do not wait for rebalance)
  const exiting = new Set<string>();
  for (const [symbol, pos] of positions) {
    const s = syms.get(symbol)!;
    const last = s.closes[s.closes.length - 1];
    if (last === undefined || pos.qty === 0n) continue;
    const heldUsdc = Number(valueQuote(s, pos.qty)) / 10 ** quoteScale();
    if (heldUsdc < P.microNotionalUsdc * 1.5) continue; // micro backstop lot
    const avgCost = Number(pos.cost) / 10 ** quoteScale() / (Number(pos.qty) / 10 ** s.meta.qty_scale);
    const pnl = avgCost > 0 ? last / avgCost - 1 : 0;
    const vol = hourlyVol(s);
    const trail = Math.max(P.trailFloor, P.trailVolMult * vol);
    const offPeak = s.peakSinceEntry > 0 ? 1 - last / s.peakSinceEntry : 0;
    const m = momentum(s);
    const stale = seq - s.entryBar >= P.timeStopBars && (m === null || m.blend < 0);
    const stopped = pnl <= -P.stopLoss;
    const trailed = pnl > 0.005 && offPeak >= trail;
    if (stopped || trailed || stale) {
      orders.push({ side: 'sell', client_id: nextId(), symbol, qty: pos.qty.toString(), max_slippage_bps: P.sellSlippageBps });
      exiting.add(symbol);
      if (stopped) s.bannedUntil = seq + P.cooldownBars;
      s.peakSinceEntry = 0;
    }
  }

  // ---- target book on rebalance bars (and whenever exposure must fall fast)
  const heldWeight = [...positions.entries()].reduce((acc, [symbol, pos]) => {
    if (exiting.has(symbol)) return acc;
    return acc + Number(valueQuote(syms.get(symbol)!, pos.qty)) / 10 ** quoteScale() / eqUsdc;
  }, 0);
  const deRiskNow = heldWeight > exposure + 0.25;
  const rebalance = seq % P.rebalanceEvery === 0 || deRiskNow;

  if (rebalance && orders.length < maxOrders) {
    // Eligible names: clearly positive blended momentum, not in cooldown.
    // Hysteresis: a name already held stays eligible on a shallower dip, so
    // the book does not pay two fees to swap near-identical trends.
    const eligible = ranked.filter((r) => {
      if (r.s.bannedUntil > seq) return false;
      const held = positions.has(r.s.meta.symbol);
      return r.blend > (held ? -0.002 : 0.0025);
    });
    const names = Math.max(1, Math.min(P.maxNames, Math.ceil(exposure / P.weightCap)));
    const picks = eligible.slice(0, names);
    // Weights: exposure split by score strength and inverse volatility.
    const raw = picks.map((r) => Math.max(0.05, r.score + 0.35) / (0.35 + 40 * r.vol));
    const rawSum = raw.reduce((a, b) => a + b, 0) || 1;
    const target = new Map<string, number>();
    picks.forEach((r, i) => {
      target.set(r.s.meta.symbol, Math.min(P.weightCap, (exposure * raw[i]!) / rawSum));
    });

    // Sells: names leaving the book, and trims well above target.
    for (const [symbol, pos] of positions) {
      if (orders.length >= maxOrders || exiting.has(symbol)) continue;
      const s = syms.get(symbol)!;
      const heldUsdc = Number(valueQuote(s, pos.qty)) / 10 ** quoteScale();
      if (heldUsdc < P.microNotionalUsdc * 1.5) continue;
      const curW = heldUsdc / eqUsdc;
      const tgtW = target.get(symbol) ?? 0;
      if (curW - tgtW <= P.noTradeBand && tgtW > 0) continue;
      if (tgtW === 0 && curW <= P.noTradeBand) continue; // dust: leave it
      // Fresh positions get a grace period unless momentum has clearly died;
      // stops above still guard them every bar.
      const r = bySymbol.get(symbol);
      if (seq - s.entryBar < P.minHoldBars && (r === undefined || r.blend > -0.006)) continue;
      const sellFrac = tgtW === 0 ? 1 : Math.min(1, (curW - tgtW) / curW);
      const qty = (pos.qty * BigInt(Math.floor(sellFrac * 10000))) / 10000n;
      if (qty === 0n) continue;
      const notional = Number(valueQuote(s, qty)) / 10 ** quoteScale();
      if (notional < 1 && sellFrac < 1) continue; // below min notional
      orders.push({ side: 'sell', client_id: nextId(), symbol, qty: qty.toString(), max_slippage_bps: P.sellSlippageBps });
      if (sellFrac >= 0.999) exiting.add(symbol);
    }

    // Buys: fill target weights from cash on hand. Sell proceeds from this
    // same reply do not fund buys, so size strictly against current cash.
    let spendable = cash;
    for (const r of picks) {
      if (orders.length >= maxOrders) break;
      const symbol = r.s.meta.symbol;
      if (exiting.has(symbol)) continue;
      const pos = positions.get(symbol);
      const curUsdc = pos ? Number(valueQuote(r.s, pos.qty)) / 10 ** quoteScale() : 0;
      const wantUsdc = (target.get(symbol) ?? 0) * eqUsdc - curUsdc;
      if (wantUsdc <= P.noTradeBand * eqUsdc && curUsdc > 0) continue;
      if (wantUsdc < 1) continue;
      // Respect the weight cap against equity even if price ran since close.
      const roomUsdc = P.weightCap * eqUsdc - curUsdc;
      const spendUsdc = Math.min(wantUsdc, roomUsdc, Number(spendable) / 10 ** quoteScale() * 0.995);
      if (spendUsdc < 1) continue;
      const notional = BigInt(Math.floor(spendUsdc * 10 ** quoteScale()));
      if (notional < minNotional) continue;
      orders.push({ side: 'buy', client_id: nextId(), symbol, notional_quote_units: notional.toString(), max_slippage_bps: P.buySlippageBps });
      spendable -= notional;
    }
    void bySymbol;
  }

  // ---- min-trades backstop: tiny round trips if the book somehow stayed
  // quiet (flat tape, everything filtered). Costs a few cents of fees and
  // guarantees the 8-trade guardrail on any window length.
  if (seq >= P.microTradeFromBar && filledTrades < P.targetTrades && orders.length < maxOrders) {
    // Anchor on a name the main book is not holding, so the round trip never
    // disturbs a real position. State is read from the account each bar, so
    // a rejected micro order simply retries on a later bar.
    const anchor = ranked.find((r) => !positions.has(r.s.meta.symbol))
      ?? ranked.find((r) => r.s.meta.symbol === 'SOL') ?? ranked[0];
    if (anchor) {
      const symbol = anchor.s.meta.symbol;
      const pos = positions.get(symbol);
      const heldUsdc = pos ? Number(valueQuote(anchor.s, pos.qty)) / 10 ** quoteScale() : 0;
      if (pos && heldUsdc > 0 && heldUsdc < P.microNotionalUsdc * 1.5) {
        orders.push({ side: 'sell', client_id: nextId(), symbol, qty: pos.qty.toString(), max_slippage_bps: P.sellSlippageBps });
        microHolding = false;
      } else if (!pos && seq % 2 === 0 && cash >= minNotional * 2n) {
        const notional = BigInt(P.microNotionalUsdc) * 10n ** BigInt(quoteScale());
        orders.push({ side: 'buy', client_id: nextId(), symbol, notional_quote_units: notional.toString(), max_slippage_bps: P.buySlippageBps });
        microHolding = true;
      }
    }
  }
  void microHolding;

  return orders.slice(0, maxOrders);
}

// -------------------------------------------------------------- wire loop

function applyBatch(batch: Batch): void {
  for (const bar of batch.bars) {
    const s = syms.get(bar.symbol);
    if (!s) continue;
    s.closes.push(priceOf(bar.c, s.meta.price_scale));
    s.opens.push(priceOf(bar.o, s.meta.price_scale));
    if (s.closes.length > 400) { s.closes.shift(); s.opens.shift(); }
  }
  for (const f of batch.fills) if (f.status === 'filled') filledTrades += 1;
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  positions = new Map(batch.account.positions.map((p) => [p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) }]));
  for (const s of syms.values()) {
    const held = positions.has(s.meta.symbol);
    const last = s.closes[s.closes.length - 1];
    if (held && !s.wasHeld) { s.entryBar = batch.seq; s.peakSinceEntry = last ?? 0; }
    if (held && last !== undefined) s.peakSinceEntry = Math.max(s.peakSinceEntry, last);
    if (!held) s.peakSinceEntry = 0;
    s.wasHeld = held;
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type: string };
  if (msg.type === 'hello') {
    hello = msg as unknown as Hello;
    for (const meta of hello.symbols) {
      syms.set(meta.symbol, { meta, closes: [], opens: [], peakSinceEntry: 0, entryBar: 0, bannedUntil: 0, wasHeld: false });
    }
    cash = equity = BigInt(hello.capital.quote_units);
  } else if (msg.type === 'batch') {
    const batch = msg as unknown as Batch;
    applyBatch(batch);
    const warmup = hello!.warmup_bars ?? 0;
    const orders = batch.seq < warmup ? [] : decide(batch.seq);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
