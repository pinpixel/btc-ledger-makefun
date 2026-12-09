// BTC Ledger bot: patient trend-following with an exact ledger mirror, a trailing stop and a drawdown breaker.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle line in (ETH, SOL, RAY quoted in BTC, prices are decimal
// integer strings of pBTC per whole unit), exactly one decision line out per line in:
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}   (N a whole number 20..100)
// An order fills at the open of the asset's next candle with a 0.3% fee; the score is the final BTC times
// (1 - worst drawdown). A round trip costs 0.6% while a typical candle moves only ~0.2-0.35%, so this bot
// trades rarely: it enters only on momentum that clears the fee hurdle by a wide margin, holds through noise,
// and exits only on a decisive reversal. A circuit breaker locks the equity if the drawdown still deepens.
//
// It mirrors the ledger exactly (BigInt everywhere): BTC balance, quantities, latest closes, pending orders and
// their fills at the next candle's open, so its view of equity and position sizes is the replay's own. Signals
// use plain number ratios of closes; every decision is a deterministic function of the lines seen so far.
// No clock, no randomness, no I/O beyond stdin/stdout.

const STEP_MS = 15 * 60_000;
const QTY_PER_UNIT = 10n ** 12n;
const START_PBTC = 10n ** 12n;
const HOLD = '{"action":"hold"}';

// ---- Tunable parameters (swept on the practice window; see STRATEGY.md) ----
// Design: allocate early to all three assets (exposure is what earns), then hold through noise. The only exits
// are a wide per-position catastrophe stop and the portfolio breaker — in a rising or choppy window they stay
// silent and the bot tracks buy-and-hold; in a falling window they cap the drawdown the score multiplies by.
const SLOW = 32; // slow SMA length: the trend filter for re-entries, in candles of the asset
const MOM_LB = 16; // momentum lookback, in candles (16 = 4 hours)
const MOM_MIN = 0.004; // re-entry needs close/close[-MOM_LB] - 1 above this (0.4%)
const TARGET_PCT = 33; // per-asset position size, % of total equity (three assets: ~99% invested)
const CAP_PCT = 90; // never let positions exceed this % of equity in sum
const TRAIL = 0.05; // catastrophe stop: sell when close falls this fraction under the position's peak close
const BREAKER = 0.04; // circuit breaker: at this drawdown from peak equity, sell everything and stay in cash
const COOLDOWN = 16; // candles after an exit before the asset may be bought again
const INSURE_STEP = 20; // if nothing has filled by this step, open a small insurance position (the rules' bar:
const INSURE_HOLD = 8; // an entry with no filled trade ranks below every entry that traded)

const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;

interface Pending {
  side: 'buy' | 'sell';
  /** A buy's spend in pBTC, or a sell's quantity in 10^-12 units. */
  amount: bigint;
  t: number;
}

interface AssetState {
  closes: number[]; // close prices as numbers (signal math only), oldest first, capped
  qty: bigint; // mirrored position quantity
  latest: bigint; // latest close (mirror)
  pending: Pending | null;
  peakClose: number; // highest close since the current position was opened (trailing stop)
  cooldownUntil: number; // line count before which no new buy for this asset
  lines: number; // lines seen for this asset
  allocated: boolean; // the initial allocation buy has been placed for this asset
}

const assets = new Map<string, AssetState>();
let btc = START_PBTC;
let peakEquity = START_PBTC;
let halted = false;
let everFilled = false;
let stepIndex = -1; // index of the current step (distinct candle close times seen, minus 1)
let lastT = -1;
let insurance: { asset: string; untilStep: number } | null = null;

function stateOf(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], qty: 0n, latest: 0n, pending: null, peakClose: 0, cooldownUntil: 0, lines: 0, allocated: false };
    assets.set(asset, s);
  }
  return s;
}

/** Total holdings exactly as the replay computes them: BTC plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const s of assets.values()) if (s.qty > 0n) e += value(s.qty, s.latest);
  return e;
}

function sma(xs: number[], n: number): number {
  let sum = 0;
  for (let i = xs.length - n; i < xs.length; i++) sum += xs[i]!;
  return sum / n;
}

/** Apply the fill (or rejection) of the pending order when the asset's next candle arrives, at its open. */
function settlePending(s: AssetState, t: number, open: bigint): void {
  const p = s.pending;
  if (p === null) return;
  s.pending = null;
  if (t !== p.t + STEP_MS) return; // no candle at the next step: rejected, nothing changed
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
    if (q === 0n) return; // zero_qty at the fill: rejected, no BTC taken
    btc -= p.amount;
    if (s.qty === 0n) s.peakClose = Number(open);
    s.qty += q;
    everFilled = true;
  } else {
    btc += afterFee(value(p.amount, open));
    s.qty -= p.amount;
    everFilled = true;
    if (s.qty === 0n) {
      s.peakClose = 0;
      s.cooldownUntil = s.lines + COOLDOWN;
    }
  }
}

/** Record a buy exactly as the replay would take it; returns the answer line, or null when it would be rejected. */
function placeBuy(s: AssetState, t: number, e: bigint, pct: number): string | null {
  const want = (e * BigInt(pct)) / 100n;
  let waiting = 0n;
  for (const o of assets.values()) if (o.pending !== null && o.pending.side === 'buy') waiting += o.pending.amount;
  if (want > btc - waiting) return null;
  s.pending = { side: 'buy', amount: want, t };
  return `{"action":"buy","pct":${pct}}`;
}

/** Record a sell of pct% of equity (capped at the position, as the replay caps it); null when it would be rejected. */
function placeSell(s: AssetState, t: number, e: bigint, pct: number): string | null {
  if (s.qty <= 0n) return null;
  const q = ((e * BigInt(pct)) / 100n * QTY_PER_UNIT) / s.latest;
  if (q === 0n) return null;
  s.pending = { side: 'sell', amount: q >= s.qty ? s.qty : q, t };
  return `{"action":"sell","pct":${pct}}`;
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const tt = t as number;
  const o = BigInt(open);
  const cl = BigInt(close);
  const s = stateOf(asset);
  if (tt !== lastT) {
    stepIndex += 1;
    lastT = tt;
  }
  settlePending(s, tt, o);
  s.latest = cl;
  s.lines += 1;
  const closeN = Number(cl);
  s.closes.push(closeN);
  if (s.closes.length > SLOW + MOM_LB + 8) s.closes.shift();
  if (s.qty > 0n && closeN > s.peakClose) s.peakClose = closeN;

  const e = equity();
  if (e > peakEquity) peakEquity = e;

  // Circuit breaker: the score's drawdown factor is set by the worst dip; once it is deep, lock what is left.
  if (!halted && peakEquity > 0n && Number(e) < Number(peakEquity) * (1 - BREAKER)) halted = true;
  if (halted) {
    if (s.qty > 0n && s.pending === null) return placeSell(s, tt, e, 100) ?? HOLD;
    return HOLD;
  }

  // Insurance: the rules rank an entry with no filled trade below every entry that traded. If the trend filter
  // never fired early on, open one small position in the first asset seen and close it a few steps later.
  if (!everFilled && insurance === null && stepIndex >= INSURE_STEP && s.qty === 0n && s.pending === null) {
    const placed = placeBuy(s, tt, e, 20);
    if (placed !== null) {
      insurance = { asset, untilStep: stepIndex + INSURE_HOLD };
      return placed;
    }
  }
  if (insurance !== null && insurance.asset === asset) {
    if (stepIndex >= insurance.untilStep && s.qty > 0n && s.pending === null) {
      const sold = placeSell(s, tt, e, 100);
      if (sold !== null) {
        insurance = null;
        return sold;
      }
    }
    if (s.qty === 0n && s.pending === null && stepIndex >= insurance.untilStep) insurance = null;
  }

  if (s.qty > 0n) {
    // Hold through noise. The only per-position exit is the catastrophe stop: the close falling TRAIL under the
    // highest close since the position opened. Everything shallower is the market breathing, and selling into
    // it only pays the 0.6% round trip.
    const trailed = s.peakClose > 0 && closeN < s.peakClose * (1 - TRAIL);
    if (trailed && s.pending === null) return placeSell(s, tt, e, 100) ?? HOLD;
    return HOLD;
  }

  if (s.pending !== null || s.lines < s.cooldownUntil) return HOLD;

  // Initial allocation: on the asset's first line, take the target position at once. Exposure from the start
  // is what earns in any window that rises or chops; the catastrophe stop and the breaker carry the downside.
  if (s.lines === 1 && !s.allocated) {
    const placed = placeBuy(s, tt, e, TARGET_PCT);
    if (placed !== null) {
      s.allocated = true;
      return placed;
    }
    return HOLD;
  }

  // Re-entry after a catastrophe exit: only once a real uptrend has re-formed (above the slow average with
  // momentum), never straight back into a falling market.
  const xs = s.closes;
  if (xs.length < SLOW + 1) return HOLD;
  const slow = sma(xs, SLOW);
  const mom = closeN / xs[xs.length - 1 - MOM_LB]! - 1;
  if (!(closeN > slow && mom > MOM_MIN)) return HOLD;
  let invested = 0n;
  for (const o of assets.values()) if (o.qty > 0n) invested += value(o.qty, o.latest);
  if (Number(invested) * 100 >= Number(e) * CAP_PCT) return HOLD;
  return placeBuy(s, tt, e, TARGET_PCT) ?? HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${decide(line)}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
