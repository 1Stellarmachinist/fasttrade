// Fastcast pipeline. Scaffold: it decides, it does not send.
//
// Do not call this from sim.mjs quoteSide or from live/paper.mjs. That
// loop is a passive maker: one quote per side, requoted on book events,
// inventory leaned by the reservation price, blocked by RiskGate (which
// also blocks exits once halted). Fastcast holds a directional book,
// rebalances every 15 minutes, and exits with a market reduce-only. They
// do not share an order.
//
// Two clocks:
//   mark()    book loop. DSL and the 7-day timeout. Not the rebalance.
//   rebalance every 15 minutes. Ranking, sizing, entries.
// observe() feeds the EMA. The span is in those samples. An EMA that is
// not warm yet blocks new entries and does not flatten a position — an
// unstarted average is not a signal to get out.
//
// A snapshot that fails (stale, empty, unreadable) does not change the
// book and does not consume the rebalance clock, so a fresh file can be
// read immediately. Stops still run.
//
// A flip (held short, target long) emits the exit and waits for the next
// rebalance to open the other side. Opening in the same call as the exit
// races an adapter that does not have reduce-only.

import { applyCost } from './cost.mjs';
import { DslPosition, positionRoe, sideSign } from './dsl.mjs';
import { rankBooks } from './rank.mjs';
import { isDue } from './schedule.mjs';
import { sizeTargets } from './size.mjs';
import { EmaGate } from './trend.mjs';
import { FastcastRisk } from './risk.mjs';

export class Fastcast {
  constructor(config, { equity, now } = {}) {
    if (!Number.isFinite(now)) throw new TypeError('fastcast now must be a finite timestamp');
    if (!Number.isFinite(equity)) throw new TypeError('fastcast equity must be a finite number');
    this.config = config;
    this.risk = new FastcastRisk(config.risk, { equity, now });
    this.emas = new Map();
    this.dsls = new Map();
    this.lastRebalance = null;
  }

  observe(symbol, price) {
    return this._ema(symbol).update(price);
  }

  mark(positions, now) {
    const exits = [];
    for (const p of positions || []) {
      const exit = this._exit(p, now);
      if (exit) exits.push(exit);
    }
    return { exits };
  }

  rebalance(snapshot, market, positions, now) {
    const book = positions || [];
    const quotes = market || {};
    const exits = this.mark(book, now).exits;
    const idle = { exits, entries: [], dropped: [], warnings: [], targets: [] };

    if (!Number.isFinite(now)) return { ...idle, due: false, blocked: 'clock' };

    const due = isDue(this.lastRebalance, now, this.config.rebalance.intervalMs);
    if (!due) return { ...idle, due: false, blocked: null };

    if (!snapshot || snapshot.ok !== true) {
      return {
        ...idle,
        due: true,
        blocked: snapshot?.reason || 'signal',
        warnings: snapshot?.warnings || [],
      };
    }

    const warnings = snapshot.warnings ? [...snapshot.warnings] : [];
    const dropped = [];
    const candidates = [];
    for (const row of snapshot.rows) {
      const q = quotes[row.symbol] || {};
      const held = book.find((p) => p.symbol === row.symbol);
      const pos = held && Number.isFinite(held.pos) ? held.pos : 0;
      const kind = q.kind || row.kind || 'spot';
      const cost = applyCost({
        mu: row.mu,
        price: q.price,
        tick: q.tick,
        pos,
        invSkew: this.config.cost.invSkew,
        kind,
        fundingRate: q.fundingRate,
        intervals: this.config.cost.fundingIntervals,
        makerBps: q.makerBps,
        spreadBps: q.spreadBps,
      });
      if (!cost.ok) {
        dropped.push({ symbol: row.symbol, book: row.book, reason: cost.reason });
        continue;
      }
      if (this.config.trend.enabled) {
        const trend = this._ema(row.symbol).last();
        if (!trend.ready) {
          dropped.push({ symbol: row.symbol, book: row.book, reason: 'trend-warmup' });
          continue;
        }
        if (trend.trend === 0 || trend.trend !== cost.side) {
          dropped.push({ symbol: row.symbol, book: row.book, reason: 'trend' });
          continue;
        }
      }
      candidates.push({
        symbol: row.symbol,
        book: row.book,
        score: cost.mu,
        sigma: row.sigma,
        annVol: row.annVol,
      });
    }

    const ranked = rankBooks(candidates, this.config.universe);
    dropped.push(...ranked.dropped);
    const targets = sizeTargets(ranked.targets, this.config.size, warnings);
    const { entries, blocked } = this._entries(targets, book, exits, dropped, now);
    this.lastRebalance = now;
    return { due: true, exits, entries, blocked, dropped, warnings, targets };
  }

  _ema(symbol) {
    let g = this.emas.get(symbol);
    if (!g) {
      g = new EmaGate(this.config.trend.emaSpan);
      this.emas.set(symbol, g);
    }
    return g;
  }

  _dsl(p) {
    const cur = this.dsls.get(p.symbol);
    if (!cur || cur.openedAt !== p.openedAt) {
      const next = new DslPosition(this.config.dsl, p.openedAt);
      this.dsls.set(p.symbol, next);
      return next;
    }
    return cur;
  }

  _exit(p, now) {
    if (!p || !p.symbol) return null;
    const dsl = this._dsl(p).update(positionRoe(p));
    if (dsl.exit) {
      return {
        symbol: p.symbol,
        reason: dsl.reason,
        type: 'market',
        reduceOnly: true,
        dsl,
      };
    }
    if (this.risk.timedOut(p.openedAt, now)) {
      return {
        symbol: p.symbol,
        reason: 'timeout',
        type: 'market',
        reduceOnly: true,
        dsl,
      };
    }
    return null;
  }

  _entries(targets, positions, exits, dropped, now) {
    const exitSet = new Set(exits.map((e) => e.symbol));
    const warmup = new Set(dropped.filter((d) => d.reason === 'trend-warmup').map((d) => d.symbol));
    const targeted = new Set(targets.filter((t) => t.side !== 0 && t.weight !== 0).map((t) => t.symbol));

    for (const p of positions) {
      if (exitSet.has(p.symbol)) continue;
      if (targeted.has(p.symbol)) continue;
      if (warmup.has(p.symbol)) continue;
      exits.push({ symbol: p.symbol, reason: 'rebalance', type: 'limit', reduceOnly: true });
      exitSet.add(p.symbol);
    }

    const entries = [];
    let blocked = null;
    for (const t of targets) {
      if (t.side === 0 || !t.weight) continue;
      if (exitSet.has(t.symbol)) continue;
      const held = positions.find((p) => p.symbol === t.symbol);
      const heldSide = held ? sideSign(held.side) : 0;
      if (held && heldSide === t.side) {
        entries.push(this._order(t, true));
        continue;
      }
      if (held && heldSide !== 0) {
        exits.push({ symbol: t.symbol, reason: 'rebalance', type: 'limit', reduceOnly: true });
        exitSet.add(t.symbol);
        continue;
      }
      const gate = this.risk.noteEntry(now);
      if (!gate.ok) {
        blocked = gate.reason;
        continue;
      }
      entries.push(this._order(t, false));
    }
    return { entries, blocked };
  }

  _order(t, resize) {
    return {
      symbol: t.symbol,
      side: t.side,
      weight: t.weight,
      book: t.book,
      score: t.score,
      type: 'limit',
      reduceOnly: false,
      resize,
    };
  }
}
