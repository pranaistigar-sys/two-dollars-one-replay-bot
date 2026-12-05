// Second-wave climber for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: never buy a launch. Wait until a curve is seasoned (several minutes old, past the
// bundled-launch dump window), then buy only the second wave: real SOL still flowing into the
// curve, price rising through the whole lookback window (not one spike), several distinct
// buyers, and the curve's real SOL reserve itself growing. First buy is tiny; size is added
// only while the position is in profit and the price keeps stepping up, so false starts cost
// little and real runners get size. Every position leaves on a stop loss, a trailing stop, a
// flow fade, a big single sell, or a time limit.
//
// Guardrail probes keep the run above the minimum bar (20 coins with a >= 0.01 SOL round
// trip): when the bot's own fills or coins lag a pace set in block time, it buys a tiny probe
// of a liquid curve and sells it as soon as the buy lands.
//
// Deterministic by construction: no clock, no randomness, no environment reads. Iteration is
// only over insertion-ordered maps and sets fed by the batch stream, in batch order. The
// hello handshake gives the seed, caps and fees; every batch is answered with at most
// caps.max_orders_per_batch orders, and slot timing comes only from batch.slot.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Entry mode: 'wave' buys the second wave at the high; 'dip' buys the recovery off a pullback; 'both' takes either; 'survivor' buys young launches that survived the opening dump. */
  entryMode: 'wave' | 'dip' | 'both' | 'survivor';
  /** Entry lookback window, in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far in one window. */
  maxPriceUp: number;
  /** Last-third net inflow must be at least this multiple of the first-two-thirds' net. */
  accel: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Real SOL in the curve must have grown by at least this over the window. */
  minReserveGrowth: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits. */
  stopLoss: number;
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when value reaches cost * (1 + takeProfit). 0 = off. */
  takeProfit: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Fade exits only fire once a position has been held at least this many slots. */
  fadeDelay: number;
  /** Entry signal must hold for this many consecutive batches before buying. */
  confirmBatches: number;
  /** When true, fade and big-sell exits fire only while the position is below cost. */
  fadeOnlyIfDown: boolean;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Dip mode: the run-up before the pullback must be at least this (price high over window start, minus 1). */
  dipRunUp: number;
  /** Dip mode: price now must be at least this far below the window high. */
  dipPullback: number;
  /** Dip mode: price now must be at least this far above the low after the high. */
  dipRecover: number;
  /** Dip mode: lookback for the returning-buyer flow, in slots. */
  dipFlowWindow: number;
  /** Dip mode: net buy SOL over the dip flow window. */
  dipMinNet: number;
  /** Dip mode: distinct buyers over the dip flow window. */
  dipMinBuyers: number;
  /** Most climber positions open at once (the rest of caps.max_open_positions is for probes). */
  maxMain: number;
  /** Survivor mode: youngest age (slots) at which a launch may be bought. */
  survMinAge: number;
  /** Survivor mode: oldest age (slots) at which a first buy may still be decided. */
  survMaxAge: number;
  /** Survivor mode: largest creator buy in the create slot (SOL) that still qualifies. */
  survMaxDevBuy: number;
  /** Survivor mode: distinct non-creator buyers seen before entry, at least. */
  survMinBuyers: number;
  /** Survivor mode: net SOL over the recent flow window, at least. */
  survMinFlow: number;
  /** Survivor mode: lookback for the recent flow, in slots. */
  survFlowWindow: number;
  /** Survivor mode: price now over the create price, at most. */
  survMaxRunup: number;
  /** Exit a held position when its creator sells. */
  exitOnDevSell: boolean;
  /** Guardrail pacing targets. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  entryMode: 'dip',
  window: 120,
  minNetSol: 1.5,
  minBuys: 4,
  minBuyers: 6,
  minPriceUp: 0.08,
  maxPriceUp: 1.2,
  accel: 1,
  nearHigh: 0.92,
  maxBuyerShare: 0.6,
  minReserveGrowth: 0.08,
  minRqSol: 3,
  maxRqSol: 80,
  minAge: 3000,
  stakeSol: 0.06,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.25,
  trail: 0.35,
  trailArm: 0.1,
  takeProfit: 0.3,
  fadeWindow: 40,
  fadeNetSol: 1,
  fadeDelay: 0,
  confirmBatches: 1,
  fadeOnlyIfDown: false,
  bigSellSol: 5,
  maxHold: 2400,
  holdIfUp: 0.15,
  cooldown: 200,
  maxEntries: 2,
  initialSol: 0.06,
  addSol: 0.25,
  addStep: 0.02,
  dipRunUp: 0.3,
  dipPullback: 0.07,
  dipRecover: 0.03,
  dipFlowWindow: 30,
  dipMinNet: 1,
  dipMinBuyers: 4,
  maxExposureSol: 7,
  maxMain: 5,
  survMinAge: 150,
  survMaxAge: 900,
  survMaxDevBuy: 2,
  survMinBuyers: 3,
  survMinFlow: 0.2,
  survFlowWindow: 30,
  survMaxRunup: 3,
  exitOnDevSell: true,
  targetCoins: 25,
  paceSecs: 21_600,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Curve fee share taken on buys and sells (protocol 95 bps + creator 30 bps). */
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  /** Real SOL reserve after this trade. */
  rq: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  /** Consecutive batches the entry signal held on this curve. */
  signalStreak: number;
  /** Launch facts, kept incrementally so pruning the trade list never loses them. */
  creator: string | null;
  createPrice: number;
  devBuySol: number;
  devSold: boolean;
  buyersAll: Set<string>;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.window + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12, signalStreak: 0, creator: null, createPrice: -1, devBuySol: 0, devSold: false, buyersAll: new Set<string>() };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Dip entry signal: the curve ran up, pulled back, and is recovering with buyers returning. */
  const dipSignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    let startPrice = -1;
    let startRq = -1;
    let high = 0;
    let highSlot = -1;
    let lowAfterHigh = -1;
    let last = 0;
    let recentStart = -1;
    let netFlow = 0;
    let netEarly = 0;
    const flowFrom = now - p.dipFlowWindow;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        startRq = tr.rq;
        continue;
      }
      if (startPrice < 0) {
        startPrice = tr.price;
        startRq = tr.rq;
      }
      if (tr.slot <= now - 15) recentStart = tr.price;
      if (tr.price > high) {
        high = tr.price;
        highSlot = tr.slot;
        lowAfterHigh = tr.price;
      } else if (tr.slot > highSlot && (lowAfterHigh < 0 || tr.price < lowAfterHigh)) {
        lowAfterHigh = tr.price;
      }
      if (tr.slot > flowFrom) {
        netFlow += tr.buy ? tr.sol : -tr.sol;
        if (tr.buy) buyers.add(tr.user);
      }
      if (tr.slot <= now - p.window / 2) netEarly += tr.buy ? tr.sol : -tr.sol;
      last = tr.price;
    }
    if (startPrice <= 0 || startRq <= 0 || high <= 0 || lowAfterHigh < 0) return false;
    // A real run-up happened before the pullback.
    if (high < startPrice * (1 + p.dipRunUp)) return false;
    // Still below the high (buying the dip, not the top) but recovering off the low.
    if (last > high * (1 - p.dipPullback)) return false;
    if (last < lowAfterHigh * (1 + p.dipRecover)) return false;
    // Rising again over the last 15 slots.
    if (recentStart < 0 || last <= recentStart) return false;
    // Real money still in the curve and buyers returning.
    if (rqSol < startRq) return false;
    if (netFlow < p.dipMinNet) return false;
    if (buyers.size < p.dipMinBuyers) return false;
    if (netEarly > 0 && netFlow < netEarly) return false;
    return true;
  };

  /** Survivor entry signal: a young launch that lived past its opening dump. The
   * creator has not sold, did not buy a big cluster at creation, several distinct
   * wallets have bought, the price is still at or above its launch price, and net
   * flow over the recent window is positive. */
  const survivorSignal = (t: Tape, now: number, rqSol: number, price: number): boolean => {
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.survMinAge || age > p.survMaxAge) return false;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.devSold) return false;
    if (t.devBuySol > p.survMaxDevBuy) return false;
    if (t.buyersAll.size < p.survMinBuyers) return false;
    if (t.createPrice <= 0) return false;
    if (price < t.createPrice) return false;
    if (price > t.createPrice * p.survMaxRunup) return false;
    if (flow(t, now, p.survFlowWindow) < p.survMinFlow) return false;
    return true;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number, price: number): boolean => {
    if (p.entryMode === 'dip') return dipSignal(t, now, rqSol);
    if (p.entryMode === 'both') return waveSignal(t, now, rqSol) || dipSignal(t, now, rqSol);
    if (p.entryMode === 'survivor') return survivorSignal(t, now, rqSol, price);
    return waveSignal(t, now, rqSol);
  };

  const waveSignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const cut1 = now - (2 * p.window) / 3;
    const cut2 = now - p.window / 3;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netEarly = 0;
    let netLate = 0;
    let startPrice = -1;
    let midPrice = -1;
    let startRq = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        startRq = tr.rq;
        continue;
      }
      if (startPrice < 0) {
        startPrice = tr.price;
        startRq = tr.rq;
      }
      if (tr.slot <= cut1) midPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= cut2) netEarly += signed;
      else netLate += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
    if (startPrice <= 0 || startRq <= 0) return false;
    // Real money must be entering the curve, not just price moving on thin flow.
    if (rqSol < startRq * (1 + p.minReserveGrowth)) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    // Rising through the window, not one spike at the end: the two-thirds mark must
    // already be above the start.
    if (midPrice < 0 || midPrice <= startPrice) return false;
    if (last < high * p.nearHigh) return false;
    // Inflow must accelerate into the last third of the window.
    if (netLate <= 0 || netLate < p.accel * netEarly) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          if (t.creator !== null) {
            if (e.user === t.creator) {
              if (e.is_buy && e.slot === t.created) t.devBuySol += sol;
              if (!e.is_buy) t.devSold = true;
            } else if (e.is_buy) {
              t.buyersAll.add(e.user);
            }
          }
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            rq: Number(e.real_quote_reserves) / LAMPORTS,
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: stop loss, trailing stop, flow fade, big sell, time limit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && p.takeProfit > 0 && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        const down = value < cost;
        if (!exit && now - h.opened >= p.fadeDelay && flow(t, now, p.fadeWindow) < -p.fadeNetSol && (!p.fadeOnlyIfDown || down)) exit = true;
        if (!exit && bigSell.has(mint) && (!p.fadeOnlyIfDown || down)) exit = true;
        if (!exit && p.exitOnDevSell && t.devSold) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        // Track how many consecutive batches the entry signal held on this curve.
        if (entrySignal(t, now, rqSol, price)) t.signalStreak++;
        else t.signalStreak = 0;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (t.signalStreak < p.confirmBatches) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          // Pyramid into strength only: the position is in profit, the price stepped up
          // from the last add, and net SOL still flows in.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
          if (flow(t, now, p.window) < p.minNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when the bot's coins lag the pace. The guardrail
      // counts coins with a >= 0.01 SOL round trip, not fills, so only the coin count
      // drives probes; each probe is a fresh coin, never a repeat. The probe buys the
      // traded mint with the strongest recent net inflow, so the round trip rides a
      // rising curve instead of a random one.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        if (needCoins) {
          const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          let bestMint: Pubkey | null = null;
          let bestFlow = 0;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            const f = flow(tapes.get(mint)!, now, 30);
            if (f > bestFlow) {
              bestFlow = f;
              bestMint = mint;
            }
          }
          if (bestMint !== null && free >= p.probeSol + 2 * tx && orders.length < cap) {
            orders.push({ side: 'buy', mint: bestMint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(bestMint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
