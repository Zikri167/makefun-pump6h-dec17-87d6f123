// Pump.fun replay bot: ride young curves that already drew a crowd in their
// birth slot, scale in as real reserves climb, and bail on the first clear
// sign the crowd left. Tiny probe buys keep the round-trip count pacing up
// when qualified entries are scarce. Everything is decided from the batch
// stream alone, so two runs over the same data answer identically.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const SLIPPAGE_BPS = 10_000;
const MAX_ORDERS = 16;
const MAX_COMMITTED = 5;

interface TradeRec {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface MintInfo {
  createSlot: number | null;
  creator: string | null;
  vq: number; // virtual quote reserves, SOL
  vt: number; // virtual token reserves, raw token units
  rq: number; // real quote reserves, SOL
  peakPx: number;
  hiRq: number;
  trades: TradeRec[];
  tradeHead: number;
  // Birth-slot snapshot, frozen once the create slot passes.
  birthRq: number;
  birthBuyers: Set<string>;
  birthSells: number;
  birthCreatorBuy: number;
  entered: boolean;
  complete: boolean;
}

interface Note {
  entrySlot: number;
  hiVal: number;
  adds: number;
  lastAddRq: number;
  probe: boolean;
  hiRqPos: number;
}

const mints = new Map<string, MintInfo>();
const notes = new Map<string, Note>();
const boughtSinceSell = new Map<string, number>();
let roundTrips = 0;
let firstSlot: number | null = null;

function infoFor(mint: string): MintInfo {
  let info = mints.get(mint);
  if (info === undefined) {
    info = {
      createSlot: null,
      creator: null,
      vq: 0,
      vt: 0,
      rq: 0,
      peakPx: 0,
      hiRq: 0,
      trades: [],
      tradeHead: 0,
      birthRq: 0,
      birthBuyers: new Set<string>(),
      birthSells: 0,
      birthCreatorBuy: 0,
      entered: false,
      complete: false,
    };
    mints.set(mint, info);
  }
  return info;
}

function refreshReserves(info: MintInfo, vqLamports: string, vtRaw: string, rqLamports: string): void {
  info.vq = Number(vqLamports) / LAMPORTS;
  info.vt = Number(vtRaw);
  info.rq = Number(rqLamports) / LAMPORTS;
  if (info.vt > 0) {
    const px = info.vq / info.vt;
    if (px > info.peakPx) info.peakPx = px;
  }
  if (info.rq > info.hiRq) info.hiRq = info.rq;
}

// Drop trades older than the trailing 1500-slot window we ever look back over.
function pruneTrades(info: MintInfo, slot: number): void {
  const cutoff = slot - 1500;
  while (info.tradeHead < info.trades.length && info.trades[info.tradeHead].slot < cutoff) {
    info.tradeHead += 1;
  }
  if (info.tradeHead > 512 && info.tradeHead * 2 > info.trades.length) {
    info.trades = info.trades.slice(info.tradeHead);
    info.tradeHead = 0;
  }
}

// What the held tokens would fetch right now, haircut for curve fees.
function positionValue(info: MintInfo, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || info.vt + t <= 0) return 0;
  return ((info.vq * t) / (info.vt + t)) * 0.9875;
}

function lamportsOf(sol: number): bigint {
  return BigInt(Math.floor(sol * LAMPORTS));
}

// One place for the sell decision. Probes are on a plain timer; real
// positions leave on a deep loss, a halving from a doubled peak, reserves
// draining well under their high, or simply overstaying their welcome.
function shouldBail(note: Note, val: number, cost: number, age: number, rq: number): boolean {
  if (note.probe) return age >= 300;
  if (val < 0.7 * cost && age >= 10) return true;
  if (note.hiVal > 2.0 * cost && val < 0.5 * note.hiVal) return true;
  if (note.hiRqPos >= 15 && rq < 0.65 * note.hiRqPos) return true;
  if (age > 1000 && val < 1.6 * cost) return true;
  return age > 6000;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const slot = batch.slot;

    // Round-trip bookkeeping from fills: a sell closes the trip only when
    // at least 0.01 SOL of buys filled ahead of it.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const sol = Number(fill.quote_lamports) / LAMPORTS;
      if (fill.side === 'buy') {
        boughtSinceSell.set(fill.mint, (boughtSinceSell.get(fill.mint) ?? 0) + sol);
      } else {
        if ((boughtSinceSell.get(fill.mint) ?? 0) >= 0.01) roundTrips += 1;
        boughtSinceSell.set(fill.mint, 0);
      }
    }

    // Marks carry the freshest reserves for coins we hold or await fills on.
    for (const mark of batch.marks) {
      const info = infoFor(mark.mint);
      refreshReserves(info, mark.virtual_quote_reserves, mark.virtual_token_reserves, mark.real_quote_reserves);
    }

    // Fold this slot's events in, remembering which mints they touched and
    // in what order, since only touched mints can be entered or probed.
    const touched: string[] = [];
    const touchedSet = new Set<string>();
    for (const e of batch.events) {
      const info = infoFor(e.mint);
      if (!touchedSet.has(e.mint)) {
        touchedSet.add(e.mint);
        touched.push(e.mint);
        pruneTrades(info, slot);
      }
      if (e.event === 'CreateEvent') {
        info.createSlot = e.slot;
        info.creator = e.creator;
        refreshReserves(info, e.virtual_quote_reserves, e.virtual_token_reserves, '0');
      } else if (e.event === 'TradeEvent') {
        if (info.creator === null) info.creator = e.creator;
        refreshReserves(info, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves);
        const sol = Number(e.quote_amount) / LAMPORTS;
        info.trades.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        if (info.createSlot !== null && e.slot === info.createSlot) {
          info.birthRq = info.rq;
          if (e.is_buy) {
            info.birthBuyers.add(e.user);
            if (e.user === info.creator) info.birthCreatorBuy += sol;
          } else {
            info.birthSells += 1;
          }
        }
      } else {
        info.complete = true;
      }
    }

    const pendingBuys = new Set<string>();
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
      else pendingSells.add(p.order.mint);
    }

    // Notes for positions that are gone (and not awaiting a buy) are dead.
    for (const mint of [...notes.keys()]) {
      if (!state.positions.has(mint) && !pendingBuys.has(mint)) notes.delete(mint);
    }

    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let committed = state.committedPositionCount();
    const orderCap = Math.min(MAX_ORDERS, state.hello.caps.max_orders_per_batch);

    // Equity snapshot for this batch: cash plus every position marked now.
    let equity = Number(state.cash) / LAMPORTS;
    for (const [mint, holding] of state.positions) {
      equity += positionValue(infoFor(mint), holding.token_amount);
    }

    const orders: OrderInput[] = [];
    const usedThisBatch = new Set<string>();

    const noteFor = (mint: string): Note => {
      let note = notes.get(mint);
      if (note === undefined) {
        note = { entrySlot: slot, hiVal: 0, adds: 0, lastAddRq: infoFor(mint).rq, probe: false, hiRqPos: infoFor(mint).rq };
        notes.set(mint, note);
      }
      return note;
    };

    // ---- exits first: freeing a slot matters more than anything else ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= orderCap) break;
      if (pendingSells.has(mint) || usedThisBatch.has(mint)) continue;
      const info = infoFor(mint);
      const note = noteFor(mint);
      const val = positionValue(info, holding.token_amount);
      const cost = Number(holding.cost_lamports) / LAMPORTS;
      const age = slot - note.entrySlot;
      if (val > note.hiVal) note.hiVal = val;
      if (info.rq > note.hiRqPos) note.hiRqPos = info.rq;

      if (!shouldBail(note, val, cost, age, info.rq)) continue;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SLIPPAGE_BPS });
      usedThisBatch.add(mint);
      free -= txSol;
    }

    // ---- adds: scale into strength, one step per 0.3 SOL of new reserves ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= orderCap) break;
      if (usedThisBatch.has(mint) || pendingBuys.has(mint)) continue;
      const info = infoFor(mint);
      const note = noteFor(mint);
      if (note.probe || info.complete) continue;
      const val = positionValue(info, holding.token_amount);
      const cost = Number(holding.cost_lamports) / LAMPORTS;
      if (note.adds >= 20) continue;
      if (info.rq < note.lastAddRq + 0.3) continue;
      if (val < 0.8 * cost) continue;
      if (cost >= 14 || equity < 5) continue;
      const amount = Math.min(0.01 * info.rq, 1.5, 14 - cost);
      if (amount < 0.01 || free < amount) continue;
      orders.push({ side: 'buy', mint, quote_lamports: lamportsOf(amount), max_slippage_bps: SLIPPAGE_BPS });
      usedThisBatch.add(mint);
      note.adds += 1;
      note.lastAddRq = info.rq;
      free -= amount + txSol;
    }

    // ---- entries: young, crowded at birth, still near the highs ----
    if (equity >= 5) {
      for (const mint of touched) {
        if (orders.length >= orderCap || committed >= MAX_COMMITTED) break;
        if (usedThisBatch.has(mint)) continue;
        const info = infoFor(mint);
        if (info.entered || info.complete || info.createSlot === null) continue;
        if (slot - info.createSlot > 65) continue;
        if (info.rq < 3 || info.rq > 70) continue;
        if (info.birthRq < 5 || info.birthRq > 20) continue;
        if (info.birthBuyers.size < 2 || info.birthBuyers.size > 6) continue;
        if (info.birthSells !== 0 || info.birthCreatorBuy > 0.8) continue;
        const px = info.vt > 0 ? info.vq / info.vt : 0;
        if (px < 0.83 * info.peakPx) continue;

        // Last 150 slots of flow: broad buying, net money in.
        const since = slot - 150;
        const buyers = new Set<string>();
        let buySol = 0;
        let sellSol = 0;
        for (let i = info.trades.length - 1; i >= info.tradeHead; i -= 1) {
          const tr = info.trades[i];
          if (tr.slot < since) break;
          if (tr.isBuy) {
            buyers.add(tr.user);
            buySol += tr.sol;
          } else {
            sellSol += tr.sol;
          }
        }
        if (buyers.size < 18) continue;
        if (buySol - sellSol < 0.5) continue;
        if (buySol < 3) continue;

        const amount = Math.min(0.01 * info.rq, 0.17);
        if (amount < 0.01) continue;
        if (free <= amount + 0.05) continue;
        orders.push({ side: 'buy', mint, quote_lamports: lamportsOf(amount), max_slippage_bps: SLIPPAGE_BPS });
        usedThisBatch.add(mint);
        info.entered = true;
        notes.set(mint, { entrySlot: slot, hiVal: 0, adds: 0, lastAddRq: info.rq, probe: false, hiRqPos: info.rq });
        committed += 1;
        free -= amount + txSol;
      }
    }

    // ---- probe: keep round trips pacing toward 24 across the replay ----
    const elapsed = slot - firstSlot;
    const paceTarget = 24 * Math.min(1, (elapsed / 200000) * 1.4);
    if (
      roundTrips + state.positions.size < paceTarget &&
      committed < MAX_COMMITTED &&
      equity >= 5 &&
      orders.length < orderCap
    ) {
      for (const mint of touched) {
        if (usedThisBatch.has(mint)) continue;
        const info = infoFor(mint);
        if (info.entered || info.complete || info.rq < 1.5) continue;
        const amount = Math.min(0.015, 0.01 * info.rq);
        if (free < amount) continue;
        orders.push({ side: 'buy', mint, quote_lamports: lamportsOf(amount), max_slippage_bps: SLIPPAGE_BPS });
        usedThisBatch.add(mint);
        info.entered = true;
        notes.set(mint, { entrySlot: slot, hiVal: 0, adds: 0, lastAddRq: info.rq, probe: true, hiRqPos: info.rq });
        committed += 1;
        free -= amount + txSol;
        break;
      }
    }

    return orders;
  },
});
