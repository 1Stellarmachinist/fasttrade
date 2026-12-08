// Fastcast invariants: config fails closed, the ratchet only tightens,
// the risk machine halts entries and still allows exits. The rest of the
// pipeline is covered where a wrong sign would trade the wrong book.

import assert from 'node:assert/strict';
import { reservationPrice } from '../strategy.mjs';
import {
  DEFAULT_CONFIG, validateConfig, ConfigError, loadConfig,
  RECOMMENDED_SEAM, parseSnapshot, snapshotOpts,
  FileForecastSource, HttpForecastSource, IpcForecastSource, createForecastSource,
  applyCost, inventoryReturnLean, fundingPenalty, entryHurdle,
  EmaGate, rankBooks, sizeTargets, isDue,
  DslPosition, positionRoe,
  FastcastRisk,
  NullExecution, REQUIRED_ORDER_TYPES, VENUE_CAPS,
  Fastcast,
} from './index.mjs';

const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

const clone = (o) => JSON.parse(JSON.stringify(o));

function edited(mut) {
  const base = clone(DEFAULT_CONFIG);
  mut(base);
  return validateConfig(base);
}

const DAY = Date.UTC(2026, 11, 8, 12, 0, 0);
const NEXT = Date.UTC(2026, 11, 9, 0, 0, 1);

export function runFastcastTests(test) {
  console.log('fastcast config:');

  test('default config matches the spec and is frozen', () => {
    const c = DEFAULT_CONFIG;
    assert.equal(c.signal.source, RECOMMENDED_SEAM);
    assert.equal(c.signal.url, 'http://127.0.0.1:8000/api/market/forecast');
    assert.equal(c.rebalance.intervalMs, 15 * 60 * 1000);
    assert.equal(c.cost.invSkew, 0.1);
    assert.deepEqual(c.universe.books, ['crypto', 'xyz']);
    assert.equal(c.dsl.hardStopRoe, -0.15);
    assert.equal(c.dsl.armRoe, 0.08);
    assert.equal(c.dsl.tiers.length, 5);
    assert.equal(c.dsl.tiers[0].lock, 0.3);
    assert.equal(c.dsl.tiers[4].lock, 0.85);
    const step = (0.85 - 0.30) / 4;
    for (let i = 0; i < 5; i++) {
      assert.ok(near(c.dsl.tiers[i].lock, 0.30 + i * step), `tier ${i} lock`);
      assert.ok(near(c.dsl.tiers[i].minPeakRoe, 0.08 + i * 0.04), `tier ${i} peak`);
    }
    assert.equal(c.risk.dailyLossHalt, 0.15);
    assert.equal(c.risk.drawdownHalt, 0.25);
    assert.equal(c.risk.maxEntriesPerDay, 8);
    assert.equal(c.risk.consecutiveLosses, 3);
    assert.equal(c.risk.maxHoldMs, 7 * 24 * 60 * 60 * 1000);
    assert.equal(c.size.barsPerYearByBook.crypto, 365 * 24 * 4);
    assert.equal(c.size.barsPerYearByBook.xyz, 252 * 26);
    assert.equal(Object.isFrozen(c), true);
    assert.equal(Object.isFrozen(c.dsl.tiers), true);
    assert.throws(() => { c.risk.maxEntriesPerDay = 1; }, TypeError);
    const again = loadConfig(new URL('./default.json', import.meta.url));
    assert.deepEqual(again, c);
  });

  test('config rejects a ratchet that loosens, a non-negative hard stop, and unknown keys', () => {
    const badLock = clone(DEFAULT_CONFIG);
    badLock.dsl.tiers[3].lock = 0.1;
    assert.throws(() => validateConfig(badLock), (e) => {
      assert.equal(e.name, 'ConfigError');
      assert.ok(e.problems.some((p) => p.includes('lock')));
      return true;
    });

    const badStop = clone(DEFAULT_CONFIG);
    badStop.dsl.hardStopRoe = 0.01;
    assert.throws(() => validateConfig(badStop), ConfigError);

    const badArm = clone(DEFAULT_CONFIG);
    badArm.dsl.tiers[0].minPeakRoe = 0.5;
    assert.throws(() => validateConfig(badArm), (e) => {
      assert.ok(e.problems.some((p) => p.includes('armRoe')));
      return true;
    });

    const extra = clone(DEFAULT_CONFIG);
    extra.risk.nice = true;
    assert.throws(() => validateConfig(extra), (e) => {
      assert.ok(e.problems.some((p) => p.includes('unknown')));
      return true;
    });

    const src = clone(DEFAULT_CONFIG);
    src.signal.source = 'socket';
    assert.throws(() => validateConfig(src), ConfigError);

    const books = clone(DEFAULT_CONFIG);
    books.universe.longFrac = 0.7;
    books.universe.shortFrac = 0.7;
    assert.throws(() => validateConfig(books), ConfigError);

    const entries = clone(DEFAULT_CONFIG);
    entries.risk.maxEntriesPerDay = 0;
    assert.throws(() => validateConfig(entries), ConfigError);

    assert.throws(() => validateConfig(null), ConfigError);
  });

  console.log('fastcast dsl:');

  test('phase 1 hard-stops at -15% ROE and not before', () => {
    const dsl = DEFAULT_CONFIG.dsl;
    const hold = new DslPosition(dsl);
    const above = hold.update(dsl.hardStopRoe + 1e-4);
    assert.equal(above.exit, false);
    assert.equal(above.phase, 'hard');
    assert.equal(above.stopRoe, dsl.hardStopRoe);

    const stop = new DslPosition(dsl);
    const at = stop.update(dsl.hardStopRoe);
    assert.equal(at.exit, true);
    assert.equal(at.reason, 'hard_stop');

    const gap = new DslPosition(dsl);
    assert.equal(gap.update(-0.40).reason, 'hard_stop');
  });

  test('a green trade below the arm does not lock anything', () => {
    const pos = new DslPosition(DEFAULT_CONFIG.dsl);
    const v = pos.update(0.05);
    assert.equal(v.phase, 'hard');
    assert.equal(v.tier, -1);
    assert.equal(v.lock, 0);
    assert.equal(v.stopRoe, -0.15);
    assert.equal(v.exit, false);
    assert.equal(pos.update(0.01).exit, false);
  });

  test('five tiers lock 30% through 85% of the peak and only tighten', () => {
    const dsl = DEFAULT_CONFIG.dsl;
    const pos = new DslPosition(dsl);
    let prev = dsl.hardStopRoe;
    for (let i = 0; i < dsl.tiers.length; i++) {
      const peak = dsl.tiers[i].minPeakRoe;
      const v = pos.update(peak);
      assert.equal(v.exit, false, `tier ${i} should hold at the peak`);
      assert.equal(v.phase, 'ratchet');
      assert.equal(v.tier, i);
      assert.ok(near(v.lock, dsl.tiers[i].lock));
      assert.ok(near(v.stopRoe, peak * dsl.tiers[i].lock), `stop at tier ${i}`);
      assert.ok(v.stopRoe >= prev - 1e-12);
      prev = v.stopRoe;
    }
    const armed = pos.view();
    const pull = pos.update(armed.stopRoe + 0.01);
    assert.equal(pull.exit, false);
    assert.equal(pull.tier, 4, 'a pullback must not step the tier down');
    assert.ok(near(pull.peakRoe, dsl.tiers[4].minPeakRoe));
    const stopped = pos.update(armed.stopRoe);
    assert.equal(stopped.exit, true);
    assert.equal(stopped.reason, 'ratchet');
    assert.equal(pos.update(1).exit, true, 'an exit stays exited');
    assert.equal(pos.update(1).reason, 'ratchet');
  });

  test('arming at exactly +8% locks 30% and exits when that much is given back', () => {
    const pos = new DslPosition(DEFAULT_CONFIG.dsl);
    const armed = pos.update(0.08);
    assert.equal(armed.phase, 'ratchet');
    assert.equal(armed.tier, 0);
    assert.ok(near(armed.stopRoe, 0.024));
    assert.equal(pos.update(0.05).exit, false);
    assert.equal(pos.update(0.024).reason, 'ratchet');
  });

  test('one print can arm the top tier without exiting', () => {
    const pos = new DslPosition(DEFAULT_CONFIG.dsl);
    const v = pos.update(0.24);
    assert.equal(v.exit, false);
    assert.equal(v.tier, 4);
    assert.ok(near(v.lock, 0.85));
    assert.ok(near(v.stopRoe, 0.24 * 0.85));
  });

  test('non-finite ROE exits, configurable tiers are honoured', () => {
    assert.equal(new DslPosition(DEFAULT_CONFIG.dsl).update(NaN).reason, 'nonfinite');
    assert.equal(new DslPosition(DEFAULT_CONFIG.dsl).update(Infinity).reason, 'nonfinite');

    const cfg = edited((c) => {
      c.dsl.hardStopRoe = -0.2;
      c.dsl.armRoe = 0.1;
      c.dsl.tiers = [{ minPeakRoe: 0.1, lock: 0.5 }];
    });
    const pos = new DslPosition(cfg.dsl);
    assert.equal(pos.update(-0.19).exit, false);
    const armed = pos.update(0.2);
    assert.ok(near(armed.stopRoe, 0.1));
    assert.equal(pos.update(0.1).reason, 'ratchet');
  });

  test('ROE is side * price change over entry, unless the caller passes the venue figure', () => {
    assert.ok(near(positionRoe({ side: 1, entry: 100, mark: 115 }), 0.15));
    assert.ok(near(positionRoe({ side: -1, entry: 100, mark: 85 }), 0.15));
    assert.ok(near(positionRoe({ side: 'short', entry: 50, mark: 40 }), 0.2));
    assert.ok(near(positionRoe({ side: 'long', entry: 100, mark: 80 }), -0.2));
    assert.equal(Number.isFinite(positionRoe({ side: 1, entry: 0, mark: 10 })), false);
    assert.equal(Number.isFinite(positionRoe({ side: 0, entry: 100, mark: 110 })), false);
    assert.equal(positionRoe({ side: 1, entry: 100, mark: 80, roe: 0.5 }), 0.5);
  });

  console.log('fastcast risk:');

  test('daily-loss halt at -15% blocks entries, holds if equity recovers, clears next UTC day', () => {
    const r = new FastcastRisk(DEFAULT_CONFIG.risk, { equity: 1000, now: DAY });
    assert.equal(r.mark(850.01, DAY).state, 'open');
    assert.equal(r.canEnter(DAY).ok, true);

    const halted = r.mark(850, DAY);
    assert.equal(halted.state, 'daily_halt');
    assert.equal(halted.reason, 'daily_loss');
    assert.equal(r.canEnter(DAY).reason, 'daily_loss');
    assert.equal(r.allowsExit(), true);

    assert.equal(r.mark(990, DAY).state, 'daily_halt');
    const next = r.mark(990, NEXT);
    assert.equal(next.state, 'open');
    assert.equal(next.entriesToday, 0);
    assert.equal(r.canEnter(NEXT).ok, true);
  });

  test('drawdown halt at 25% from the peak sticks across days until a human clear', () => {
    const r = new FastcastRisk(DEFAULT_CONFIG.risk, { equity: 1000, now: DAY });
    r.mark(2000, DAY);
    assert.equal(r.peakEquity, 2000);
    const hit = r.mark(1500, DAY);
    assert.equal(hit.state, 'drawdown_halt');
    assert.ok(near(hit.drawdown, 0.25));
    assert.equal(r.mark(1500, NEXT).state, 'drawdown_halt');
    assert.equal(r.canEnter(NEXT).reason, 'drawdown');

    assert.equal(r.clear(NaN, NEXT).state, 'drawdown_halt');
    const cleared = r.clear(1500, NEXT);
    assert.equal(cleared.state, 'open');
    assert.equal(cleared.peakEquity, 1500);
    assert.equal(r.mark(1125, NEXT).state, 'drawdown_halt');
  });

  test('drawdown outranks a daily loss, and clear does not forgive the daily loss', () => {
    const r = new FastcastRisk(DEFAULT_CONFIG.risk, { equity: 1000, now: DAY });
    r.mark(2000, DAY);
    const both = r.mark(1400, DAY);
    assert.ok((2000 - 1400) / 2000 >= 0.25);
    assert.ok((1400 - 2000) / 2000 <= -0.15);
    assert.equal(both.state, 'drawdown_halt');
    assert.equal(r.canEnter(DAY).reason, 'drawdown');

    const onlyDaily = new FastcastRisk(DEFAULT_CONFIG.risk, { equity: 1000, now: DAY });
    onlyDaily.mark(800, DAY);
    assert.equal(onlyDaily.view().state, 'daily_halt');
    assert.equal(onlyDaily.clear(800, DAY).state, 'daily_halt');
  });

  test('non-finite or non-positive equity trips the drawdown halt', () => {
    const born = new FastcastRisk(DEFAULT_CONFIG.risk, { equity: 0, now: DAY });
    assert.equal(born.state, 'drawdown_halt');
    const r = new FastcastRisk(DEFAULT_CONFIG.risk, { equity: 1000, now: DAY });
    assert.equal(r.mark(NaN, DAY).state, 'drawdown_halt');
    const z = new FastcastRisk(DEFAULT_CONFIG.risk, { equity: 1000, now: DAY });
    assert.equal(z.mark(0, DAY).state, 'drawdown_halt');
  });

  test('consecutive losses cool down; a scratch does not count; a win resets', () => {
    const r = new FastcastRisk(DEFAULT_CONFIG.risk, { equity: 1000, now: DAY });
    r.noteClose(-1, DAY);
    r.noteClose(0, DAY);
    assert.equal(r.view().consecutiveLosses, 1);
    assert.equal(r.canEnter(DAY).ok, true);
    r.noteClose(-2, DAY);
    assert.equal(r.canEnter(DAY).ok, true);
    r.noteClose(NaN, DAY);
    assert.equal(r.view().state, 'cooldown');
    assert.equal(r.canEnter(DAY).reason, 'cooldown');
    assert.equal(r.allowsExit(), true);

    const later = DAY + DEFAULT_CONFIG.risk.cooldownMs;
    assert.equal(r.canEnter(later).ok, true);
    r.noteClose(-1, later);
    assert.equal(r.canEnter(later).reason, 'cooldown', 'the streak was never broken');

    const r2 = new FastcastRisk(DEFAULT_CONFIG.risk, { equity: 1000, now: DAY });
    r2.noteClose(-1, DAY);
    r2.noteClose(-1, DAY);
    r2.noteClose(5, DAY);
    r2.noteClose(-1, DAY);
    assert.equal(r2.view().consecutiveLosses, 1);
    assert.equal(r2.canEnter(DAY).ok, true);
  });

  test('at most 8 entries a day, and the cap resets on the UTC date', () => {
    const r = new FastcastRisk(DEFAULT_CONFIG.risk, { equity: 1000, now: DAY });
    for (let i = 0; i < 8; i++) {
      const g = r.noteEntry(DAY);
      assert.equal(g.ok, true, `entry ${i + 1}`);
      assert.equal(g.entriesToday, i + 1);
    }
    assert.equal(r.noteEntry(DAY).reason, 'entries');
    assert.equal(r.view().state, 'open');
    r.mark(1000, NEXT);
    assert.equal(r.noteEntry(NEXT).ok, true);
  });

  test('positions time out at 7 days and not one millisecond earlier', () => {
    const r = new FastcastRisk(DEFAULT_CONFIG.risk, { equity: 1000, now: DAY });
    const hold = DEFAULT_CONFIG.risk.maxHoldMs;
    assert.equal(r.timedOut(DAY, DAY + hold - 1), false);
    assert.equal(r.timedOut(DAY, DAY + hold), true);
    assert.equal(r.timedOut(NaN, DAY), true);
    assert.equal(r.timedOut(DAY, NaN), false);
  });

  console.log('fastcast signal:');

  const opts = snapshotOpts(DEFAULT_CONFIG);
  const NOW = Date.parse('2026-12-08T00:10:00.000Z');

  test('parses a Volcast forecast row and derives mu from a predicted close', () => {
    const snap = parseSnapshot({
      as_of: '2026-12-08T00:00:00.000Z',
      engine: 'chronos',
      horizon: 5,
      rows: [
        { ticker: 'AAPL', sigma: 0.02, sigma_h: 0.044, mu: 0.01, ann_vol: 0.3, engine: 'chronos', horizon: 5 },
        { ticker: 'BTC', book: 'crypto', pred_close: 105, spot: 100, sigma: 0.01, covariates: { funding: 0.0001 } },
        { ticker: 'ETH', book: 'crypto', mu: 0.02, pred_close: 90, spot: 100, sigma: 0.01 },
      ],
    }, NOW, { ...opts, bookOf: { AAPL: 'xyz' } });
    assert.equal(snap.ok, true);
    assert.equal(snap.rows[0].book, 'xyz');
    assert.equal(snap.rows[0].mu, 0.01);
    assert.equal(snap.rows[1].muSource, 'pred_close');
    assert.ok(near(snap.rows[1].mu, 0.05));
    assert.deepEqual(snap.rows[1].covariates, { funding: 0.0001 });
    assert.equal(snap.rows[2].mu, 0.02);
    assert.equal(snap.rows[2].muSource, 'mu');
    assert.ok(snap.warnings.includes('engine:chronos'));
    assert.ok(snap.warnings.includes('bar-unspecified'));
    assert.ok(snap.warnings.includes('horizon:AAPL'));
  });

  test('stale, future, empty, and unbooked forecasts do not become a book', () => {
    const row = { ticker: 'BTC', book: 'crypto', mu: 0.01, sigma: 0.01 };
    const stale = parseSnapshot({ as_of: NOW - 21 * 60 * 1000, rows: [row] }, NOW, opts);
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'stale');

    const future = parseSnapshot({ as_of: NOW + 5 * 60 * 1000, rows: [row] }, NOW, opts);
    assert.equal(future.reason, 'clock');

    const empty = parseSnapshot({ as_of: NOW, rows: [{ ticker: 'BTC', mu: 0.01 }] }, NOW, opts);
    assert.equal(empty.reason, 'empty');
    assert.equal(empty.rejected[0].reason, 'book');

    const badMu = parseSnapshot({ as_of: NOW, rows: [{ ticker: 'BTC', book: 'crypto', mu: NaN }] }, NOW, opts);
    assert.equal(badMu.reason, 'empty');
    assert.equal(badMu.rejected[0].reason, 'mu');

    assert.equal(parseSnapshot(null, NOW, opts).reason, 'shape');
    assert.equal(parseSnapshot({ rows: [row] }, NOW, opts).reason, 'as_of');

    const mismatch = parseSnapshot({
      as_of: NOW, engine: 'chronos-3', bar_ms: 86_400_000, horizon: 4, rows: [row],
    }, NOW, opts);
    assert.equal(mismatch.ok, true);
    assert.ok(mismatch.warnings.includes('bar-mismatch'));
    assert.equal(mismatch.warnings.includes('engine:chronos-3'), false);
  });

  test('file, http, and ipc sources share the parser; file is the default seam', () => {
    const body = {
      as_of: NOW,
      engine: 'chronos-3',
      horizon: 4,
      bar_ms: 900000,
      rows: [{ ticker: 'BTC', book: 'crypto', mu: 0.02, sigma: 0.01, horizon: 4 }],
    };
    const file = new FileForecastSource({ path: 'unused', readFile: () => JSON.stringify(body) });
    assert.equal(file.read(NOW, opts).rows[0].symbol, 'BTC');
    assert.equal(new FileForecastSource({ path: 'missing', readFile: () => { throw new Error('enoent'); } }).read(NOW, opts).reason, 'io');
    assert.equal(new FileForecastSource({ path: 'bad', readFile: () => '{' }).read(NOW, opts).reason, 'json');

    const httpOk = new HttpForecastSource({
      url: 'http://example.test/api/market/forecast',
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => body }),
    });
    return httpOk.read(NOW, opts).then((snap) => {
      assert.equal(snap.ok, true);
      assert.equal(snap.rows[0].mu, 0.02);
      const httpDown = new HttpForecastSource({
        url: 'http://example.test/api/market/forecast',
        fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      });
      return httpDown.read(NOW, opts);
    }).then((down) => {
      assert.equal(down.reason, 'http');
      assert.equal(down.status, 503);
    }).then(() => {
      const ipc = new IpcForecastSource();
      assert.equal(ipc.read(NOW, opts).reason, 'empty');
      const partial = new IpcForecastSource();
      assert.equal(partial.ingest('{"as_of":'), 0);
      assert.equal(partial.read(NOW, opts).reason, 'empty');
      const older = { ...body, rows: [{ ticker: 'ETH', book: 'crypto', mu: 0.01, sigma: 0.01, horizon: 4 }] };
      ipc.ingest(`${JSON.stringify(older)}\n${JSON.stringify(body)}\n`);
      assert.equal(ipc.read(NOW, opts).rows[0].symbol, 'BTC');
      assert.throws(() => ipc.ingest('{]\n'), SyntaxError);
      assert.equal(ipc.read(NOW, opts).reason, 'empty', 'a corrupt frame drops the last good one');
      assert.equal(createForecastSource(DEFAULT_CONFIG).constructor.name, 'FileForecastSource');
    });
  });

  console.log('fastcast cost, trend, rank, size:');

  test('inventory lean is the maker reservation price, in return space', () => {
    const price = 100, tick = 0.01, pos = 10, invSkew = 0.1;
    const lean = inventoryReturnLean({ price, tick, pos, invSkew });
    const fair = price / tick;
    assert.equal(lean, ((reservationPrice(fair, pos, invSkew) - fair) * tick) / price);
    assert.ok(lean < 0);
    assert.equal(inventoryReturnLean({ pos: 0, invSkew }), 0);
    assert.equal(inventoryReturnLean({ price, pos, invSkew }), null);

    const cost = applyCost({
      mu: 0.02, price, tick, pos, invSkew, kind: 'spot', makerBps: 0, spreadBps: 0,
    });
    assert.equal(cost.ok, true);
    assert.ok(near(cost.mu, 0.02 + lean));
  });

  test('funding is charged on perps only, and the fee hurdle is maker plus half the spread', () => {
    assert.equal(fundingPenalty({ fundingRate: 0.01, side: 1, intervals: 1 }), 0.01);
    assert.equal(fundingPenalty({ fundingRate: 0.01, side: -1, intervals: 1 }), -0.01);
    assert.equal(fundingPenalty({ fundingRate: NaN, side: 1, intervals: 1 }), null);
    assert.equal(entryHurdle({ makerBps: 40, spreadBps: 0 }), 0.004);
    assert.equal(entryHurdle({ makerBps: 0, spreadBps: 10 }), 0.0005);
    assert.equal(entryHurdle({ makerBps: 0 }), null);

    const spot = applyCost({
      mu: 0.02, kind: 'spot', fundingRate: 0.01, intervals: 1, makerBps: 0, spreadBps: 0, pos: 0, invSkew: 0,
    });
    assert.ok(near(spot.mu, 0.02));

    const long = applyCost({
      mu: 0.02, kind: 'perp', fundingRate: 0.01, intervals: 1, makerBps: 0, spreadBps: 0, pos: 0, invSkew: 0,
    });
    assert.ok(near(long.mu, 0.01));

    const short = applyCost({
      mu: -0.02, kind: 'perp', fundingRate: 0.01, intervals: 1, makerBps: 0, spreadBps: 0, pos: 0, invSkew: 0,
    });
    assert.ok(short.mu < -0.02);
    assert.ok(near(short.mu, -0.03));

    const missing = applyCost({
      mu: 0.02, kind: 'perp', intervals: 1, makerBps: 0, spreadBps: 0, pos: 0, invSkew: 0,
    });
    assert.equal(missing.reason, 'funding');

    const eaten = applyCost({ mu: 0.003, makerBps: 40, spreadBps: 0, pos: 0, invSkew: 0 });
    assert.equal(eaten.reason, 'cost');
    const exact = applyCost({ mu: 0.004, makerBps: 40, spreadBps: 0, pos: 0, invSkew: 0 });
    assert.equal(exact.reason, 'cost');
    const clears = applyCost({ mu: 0.005, makerBps: 40, spreadBps: 0, pos: 0, invSkew: 0 });
    assert.equal(clears.ok, true);
    const noFee = applyCost({ mu: 0.02, spreadBps: 0, pos: 0, invSkew: 0 });
    assert.equal(noFee.reason, 'fee');
  });

  test('EMA stays shut until it is seeded, then follows the sign of price versus the average', () => {
    const e = new EmaGate(3);
    assert.equal(e.update(10).ready, false);
    assert.equal(e.update(10).ready, false);
    assert.equal(e.update(NaN).n, 2);
    const up = e.update(12);
    assert.equal(up.ready, true);
    assert.equal(up.trend, 1);
    assert.ok(near(up.value, 32 / 3));
    const flat = e.update(up.value);
    assert.equal(flat.trend, 0);
  });

  test('books are ranked apart; only positive names are longed and only negative names are shorted', () => {
    const rows = [
      { symbol: 'BTC', book: 'crypto', score: 0.02 },
      { symbol: 'ETH', book: 'crypto', score: 0.005 },
      { symbol: 'SOL', book: 'crypto', score: -0.004 },
      { symbol: 'DOGE', book: 'crypto', score: -0.03 },
      { symbol: 'AAPL', book: 'xyz', score: 0.01 },
      { symbol: 'TSLA', book: 'xyz', score: -0.02 },
      { symbol: 'NO', book: 'kalshi', score: 0.9 },
    ];
    const { targets, dropped } = rankBooks(rows, {
      books: ['crypto', 'xyz'], longFrac: 0.25, shortFrac: 0.25, minNames: 2,
    });
    const side = (s) => targets.find((t) => t.symbol === s).side;
    assert.equal(side('BTC'), 1);
    assert.equal(side('DOGE'), -1);
    assert.equal(side('ETH'), 0);
    assert.equal(side('SOL'), 0);
    assert.equal(side('AAPL'), 1);
    assert.equal(side('TSLA'), -1);
    assert.equal(dropped.some((d) => d.symbol === 'NO' && d.reason === 'book'), true);

    const up = rankBooks(
      [{ symbol: 'AAA', book: 'crypto', score: 0.02 }, { symbol: 'BBB', book: 'crypto', score: 0.01 }],
      { books: ['crypto'], longFrac: 0.5, shortFrac: 0.5, minNames: 2 },
    );
    assert.equal(up.targets.find((t) => t.symbol === 'BBB').side, 0);

    const tied = rankBooks(
      [{ symbol: 'MSFT', book: 'xyz', score: 0.01 }, { symbol: 'AAPL', book: 'xyz', score: 0.01 }],
      { books: ['xyz'], longFrac: 0.5, shortFrac: 0.5, minNames: 2 },
    );
    assert.equal(tied.targets.find((t) => t.symbol === 'AAPL').side, 1);

    const thin = rankBooks(
      [{ symbol: 'SOLO', book: 'xyz', score: 0.05 }],
      { books: ['xyz'], longFrac: 0.5, shortFrac: 0.5, minNames: 2 },
    );
    assert.equal(thin.targets.length, 0);
    assert.equal(thin.dropped[0].reason, 'cross-section');
  });

  test('sizing uses per-bar sigma and the book calendar, and caps gross', () => {
    const cfg = DEFAULT_CONFIG.size;
    const rows = [
      { symbol: 'BTC', book: 'crypto', side: 1, score: 0.02, sigma: 0.01 },
      { symbol: 'DOGE', book: 'crypto', side: -1, score: -0.03, sigma: 0.01 },
    ];
    const sized = sizeTargets(rows, cfg, []);
    const ann = 0.01 * Math.sqrt(cfg.barsPerYearByBook.crypto);
    const w = Math.min(cfg.maxWeight, cfg.targetVol / ann);
    assert.ok(near(sized[0].weight, w));
    assert.ok(near(sized[1].weight, -w));
    assert.equal(sized[0].volSource, 'sigma');

    const xyz = sizeTargets(
      [{ symbol: 'AAPL', book: 'xyz', side: 1, score: 0.01, sigma: 0.01 }],
      cfg,
      [],
    );
    const annX = 0.01 * Math.sqrt(cfg.barsPerYearByBook.xyz);
    assert.ok(near(xyz[0].weight, Math.min(cfg.maxWeight, cfg.targetVol / annX)));
    assert.ok(xyz[0].weight !== sized[0].weight);

    const warn = [];
    const fallback = sizeTargets(
      [{ symbol: 'AAPL', book: 'xyz', side: 1, score: 0.01, annVol: 0.3 }],
      cfg,
      warn,
    );
    assert.ok(near(fallback[0].weight, Math.min(cfg.maxWeight, cfg.targetVol / 0.3)));
    assert.ok(warn.includes('ann-vol-unscaled:AAPL'));

    const none = [];
    const missing = sizeTargets(
      [{ symbol: 'AAPL', book: 'xyz', side: 1, score: 0.01 }],
      cfg,
      none,
    );
    assert.equal(missing[0].weight, 0);
    assert.ok(none.includes('vol:AAPL'));

    const fat = sizeTargets(
      ['A', 'B', 'C', 'D', 'E'].map((symbol, i) => ({
        symbol, book: 'crypto', side: i < 3 ? 1 : -1, score: 1, sigma: 0.0001,
      })),
      cfg,
      [],
    );
    let gross = 0;
    for (const row of fat) gross += Math.abs(row.weight);
    assert.ok(gross <= cfg.gross + 1e-9);
    assert.ok(fat[0].weight > 0 && fat[3].weight < 0);
  });

  test('rebalance is due at 15 minutes and not one millisecond earlier', () => {
    const interval = 15 * 60 * 1000;
    assert.equal(isDue(null, DAY, interval), true);
    assert.equal(isDue(DAY, DAY + interval - 1, interval), false);
    assert.equal(isDue(DAY, DAY + interval, interval), true);
    assert.equal(isDue(null, NaN, interval), false);
  });

  console.log('fastcast pipeline:');

  function bookConfig() {
    return edited((c) => {
      c.trend.emaSpan = 3;
      c.universe.longFrac = 0.25;
      c.universe.shortFrac = 0.25;
      c.universe.minNames = 2;
      c.cost.invSkew = 0;
    });
  }

  function snap(now, rows) {
    return parseSnapshot({
      as_of: now,
      engine: 'chronos-3',
      horizon: 4,
      bar_ms: 900000,
      rows,
    }, now, snapshotOpts(bookConfig()));
  }

  const names = [
    { ticker: 'BTC', book: 'crypto', mu: 0.02, sigma: 0.01, horizon: 4 },
    { ticker: 'ETH', book: 'crypto', mu: 0.005, sigma: 0.01, horizon: 4 },
    { ticker: 'SOL', book: 'crypto', mu: -0.004, sigma: 0.01, horizon: 4 },
    { ticker: 'DOGE', book: 'crypto', mu: -0.03, sigma: 0.01, horizon: 4 },
    { ticker: 'AAPL', book: 'xyz', mu: 0.01, sigma: 0.01, horizon: 4 },
    { ticker: 'TSLA', book: 'xyz', mu: -0.02, sigma: 0.01, horizon: 4 },
  ];

  function quotes() {
    const q = {};
    for (const n of names) {
      q[n.ticker] = { price: 100, tick: 0.01, makerBps: 0, spreadBps: 0, kind: 'spot' };
    }
    return q;
  }

  function warm(fc, symbol, up) {
    fc.observe(symbol, 10);
    fc.observe(symbol, 10);
    fc.observe(symbol, up ? 12 : 8);
  }

  test('a due rebalance longs the strongest and shorts the weakest inside each book', () => {
    const cfg = bookConfig();
    const fc = new Fastcast(cfg, { equity: 1000, now: DAY });
    warm(fc, 'BTC', true);
    warm(fc, 'ETH', true);
    warm(fc, 'SOL', false);
    warm(fc, 'DOGE', false);
    warm(fc, 'AAPL', true);
    warm(fc, 'TSLA', false);
    const res = fc.rebalance(snap(DAY, names), quotes(), [], DAY);
    assert.equal(res.due, true);
    assert.equal(res.blocked, null);
    const by = Object.fromEntries(res.entries.map((e) => [e.symbol, e]));
    assert.equal(by.BTC.side, 1);
    assert.ok(by.BTC.weight > 0);
    assert.equal(by.BTC.type, 'limit');
    assert.equal(by.BTC.reduceOnly, false);
    assert.equal(by.DOGE.side, -1);
    assert.ok(by.DOGE.weight < 0);
    assert.equal(by.AAPL.side, 1);
    assert.equal(by.TSLA.side, -1);
    assert.equal(by.ETH, undefined);
    assert.equal(by.SOL, undefined);
    assert.equal(fc.risk.view().entriesToday, 4);
    assert.equal(res.warnings.includes('bar-mismatch'), false);

    const again = fc.rebalance(snap(DAY + 1, names), quotes(), [
      { symbol: 'BTC', side: 1, entry: 100, mark: 101, openedAt: DAY, pos: 1 },
    ], DAY + 1);
    assert.equal(again.due, false);
    assert.equal(again.entries.length, 0);
    assert.equal(fc.risk.view().entriesToday, 4);
  });

  test('an unwarmed EMA does not open and does not flatten', () => {
    const fc = new Fastcast(bookConfig(), { equity: 1000, now: DAY });
    const held = { symbol: 'BTC', side: 1, entry: 100, mark: 101, openedAt: DAY, pos: 1 };
    const res = fc.rebalance(snap(DAY, names), quotes(), [held], DAY);
    assert.equal(res.entries.length, 0);
    assert.equal(res.exits.length, 0);
    assert.ok(res.dropped.some((d) => d.symbol === 'BTC' && d.reason === 'trend-warmup'));
  });

  test('stops fire off the rebalance clock, including while a forecast is stale', () => {
    const cfg = bookConfig();
    const fc = new Fastcast(cfg, { equity: 1000, now: DAY });
    const pos = { symbol: 'BTC', side: 1, entry: 100, openedAt: DAY, pos: 1 };
    assert.equal(fc.mark([{ ...pos, mark: 103, roe: 0.03 }], DAY).exits.length, 0);

    const armed = fc.mark([{ ...pos, mark: 108, roe: 0.08 }], DAY);
    assert.equal(armed.exits.length, 0);
    const held = fc.mark([{ ...pos, mark: 105, roe: 0.05 }], DAY);
    assert.equal(held.exits.length, 0);
    const ratcheted = fc.mark([{ ...pos, mark: 102.4, roe: 0.024 }], DAY);
    assert.equal(ratcheted.exits[0].reason, 'ratchet');
    assert.equal(ratcheted.exits[0].type, 'market');
    assert.equal(ratcheted.exits[0].reduceOnly, true);

    const fresh = new Fastcast(cfg, { equity: 1000, now: DAY });
    const hard = fresh.mark([{ ...pos, mark: 80, roe: -0.2 }], DAY);
    assert.equal(hard.exits[0].reason, 'hard_stop');
    assert.equal(fresh.mark([{ ...pos, mark: 110, roe: 0.5 }], DAY).exits[0].reason, 'hard_stop');
    const reopened = fresh.mark([{ ...pos, openedAt: DAY + 1, mark: 101, roe: 0.01 }], DAY);
    assert.equal(reopened.exits.length, 0);

    fresh.risk.mark(850, DAY);
    const stale = {
      ok: false, reason: 'stale', rows: [], warnings: [], rejected: [],
    };
    const during = fresh.rebalance(stale, quotes(), [{ ...pos, openedAt: DAY + 1, mark: 80, roe: -0.2 }], DAY);
    assert.equal(during.blocked, 'stale');
    assert.equal(during.entries.length, 0);
    assert.equal(during.exits[0].reason, 'hard_stop');
    assert.equal(fresh.lastRebalance, null, 'a refused snapshot must not burn the window');
  });

  test('a halted book still emits the hard stop and does not re-enter the name', () => {
    const cfg = bookConfig();
    const fc = new Fastcast(cfg, { equity: 1000, now: DAY });
    warm(fc, 'BTC', true);
    warm(fc, 'ETH', true);
    warm(fc, 'SOL', false);
    warm(fc, 'DOGE', false);
    fc.risk.mark(850, DAY);
    const losing = { symbol: 'BTC', side: 1, entry: 100, mark: 80, openedAt: DAY, pos: 1, roe: -0.2 };
    const res = fc.rebalance(snap(DAY, names), quotes(), [losing], DAY);
    assert.equal(res.entries.some((e) => e.symbol === 'BTC'), false);
    assert.equal(res.exits.some((e) => e.symbol === 'BTC' && e.reason === 'hard_stop'), true);
    assert.equal(res.entries.length, 0);
    assert.equal(res.blocked, 'daily_loss');
  });

  test('the entry cap stops new names, and a timeout is a reduce-only market', () => {
    const cfg = edited((c) => {
      c.trend.emaSpan = 3;
      c.universe.longFrac = 0.25;
      c.universe.shortFrac = 0.25;
      c.cost.invSkew = 0;
      c.risk.maxEntriesPerDay = 1;
    });
    const fc = new Fastcast(cfg, { equity: 1000, now: DAY });
    for (const n of names) warm(fc, n.ticker, n.mu > 0);
    const res = fc.rebalance(snap(DAY, names), quotes(), [], DAY);
    assert.deepEqual(res.entries.map((e) => e.symbol), ['BTC']);
    assert.equal(res.blocked, 'entries');

    const old = DAY - cfg.risk.maxHoldMs;
    const timed = new Fastcast(cfg, { equity: 1000, now: DAY });
    const exit = timed.mark([{ symbol: 'AAPL', side: 1, entry: 100, mark: 101, openedAt: old, pos: 1 }], DAY);
    assert.equal(exit.exits[0].reason, 'timeout');
    assert.equal(exit.exits[0].type, 'market');
    assert.equal(exit.exits[0].reduceOnly, true);
    const almost = new Fastcast(cfg, { equity: 1000, now: DAY });
    const stay = almost.mark(
      [{ symbol: 'AAPL', side: 1, entry: 100, mark: 101, openedAt: DAY - cfg.risk.maxHoldMs + 1, pos: 1 }],
      DAY,
    );
    assert.equal(stay.exits.length, 0);
  });

  test('a later rebalance resizes holdings and does not spend another entry', () => {
    const cfg = bookConfig();
    const fc = new Fastcast(cfg, { equity: 1000, now: DAY });
    for (const n of names) warm(fc, n.ticker, n.mu > 0);
    fc.rebalance(snap(DAY, names), quotes(), [], DAY);
    assert.equal(fc.risk.view().entriesToday, 4);
    const held = [
      { symbol: 'BTC', side: 1, entry: 100, mark: 101, openedAt: DAY, pos: 1 },
      { symbol: 'DOGE', side: -1, entry: 100, mark: 99, openedAt: DAY, pos: -1 },
      { symbol: 'AAPL', side: 1, entry: 100, mark: 101, openedAt: DAY, pos: 1 },
      { symbol: 'TSLA', side: -1, entry: 100, mark: 99, openedAt: DAY, pos: -1 },
    ];
    const next = DAY + 15 * 60 * 1000;
    const res = fc.rebalance(snap(next, names), quotes(), held, next);
    assert.equal(res.due, true);
    assert.equal(res.exits.length, 0);
    assert.equal(res.entries.length, 4);
    assert.equal(res.entries.every((e) => e.resize), true);
    assert.equal(fc.risk.view().entriesToday, 4);
  });

  test('a flip exits and does not open the other side in the same rebalance', () => {
    const fc = new Fastcast(bookConfig(), { equity: 1000, now: DAY });
    warm(fc, 'BTC', true);
    warm(fc, 'DOGE', false);
    const held = { symbol: 'DOGE', side: 1, entry: 100, mark: 101, openedAt: DAY, pos: 1 };
    const rows = names.filter((n) => n.ticker === 'BTC' || n.ticker === 'DOGE');
    const res = fc.rebalance(snap(DAY, rows), quotes(), [held], DAY);
    assert.equal(res.exits.some((e) => e.symbol === 'DOGE' && e.reason === 'rebalance'), true);
    assert.equal(res.entries.some((e) => e.symbol === 'DOGE'), false);
    assert.equal(res.entries.some((e) => e.symbol === 'BTC'), true);
    assert.equal(fc.risk.view().entriesToday, 1);
  });

  test('a name that fails the fee hurdle is closed on rebalance, not kept', () => {
    const cfg = bookConfig();
    const fc = new Fastcast(cfg, { equity: 1000, now: DAY });
    warm(fc, 'BTC', true);
    warm(fc, 'ETH', true);
    const q = quotes();
    q.BTC.makerBps = 300;
    const held = { symbol: 'ETH', side: 1, entry: 100, mark: 101, openedAt: DAY, pos: 1 };
    const res = fc.rebalance(snap(DAY, names.filter((n) => n.book === 'crypto')), q, [held], DAY);
    assert.equal(res.dropped.some((d) => d.symbol === 'BTC' && d.reason === 'cost'), true);
    assert.equal(res.exits.some((e) => e.symbol === 'ETH' && e.reason === 'rebalance'), true);
    assert.equal(res.entries.some((e) => e.symbol === 'ETH'), false);
  });

  test('no live adapter can express the stop, and the executor refuses', () => {
    for (const [name, cap] of Object.entries(VENUE_CAPS)) {
      assert.equal(cap.liveOrderEntry, false, name);
      assert.equal(cap.reduceOnly, false, name);
      assert.equal(cap.market, false, name);
    }
    assert.equal(VENUE_CAPS.sim.limit, true);
    assert.equal(VENUE_CAPS.sim.onePerSide, true);
    assert.equal(VENUE_CAPS.xyz.adapter, null);
    assert.equal(VENUE_CAPS.okx.funding, false);
    assert.ok(REQUIRED_ORDER_TYPES.includes('reduce-only'));
    assert.ok(REQUIRED_ORDER_TYPES.includes('market'));

    const ex = new NullExecution();
    const res = ex.submit({ symbol: 'BTC', type: 'market', reduceOnly: true });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'no-order-entry');
    assert.equal(ex.capabilities().orderEntry, false);
  });
}
