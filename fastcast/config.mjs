// Fastcast config. No schema library: this repo has zero dependencies, and a
// config that fails open is worse than a strategy that does nothing.
//
// Fractions, not percents. -15% ROE is -0.15. The 15-minute clock is
// 900000 ms. Books are ranked apart: "crypto" and "xyz" (equity) never
// share a cross-section.
//
// Numbers the spec names without a value, so they are explicit here:
// horizonBars 4 is one hour of 15-minute bars (Volcast's own default is
// 5 daily bars — a mismatch warns, it is not silently treated as the
// same forecast). The profit-lock tiers sit at +8, +12, +16, +20, +24%
// peak ROE. The consecutive-loss cooldown is 3 losing closes and 1 hour.
//
// barsPerYear: crypto is 365 * 24 * 4 fifteen-minute bars (35040). xyz is
// 252 sessions * 26 fifteen-minute bars in a 6.5h cash day (6552). Volcast's
// ann_vol uses sqrt(252/horizon) on daily bars; do not feed that number
// through this sizer without per-bar sigma. See signal.mjs.

import { readFileSync } from 'node:fs';

const SOURCES = new Set(['file', 'http', 'ipc']);

export class ConfigError extends Error {
  constructor(problems) {
    super(`invalid fastcast config:\n${problems.join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

function isObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function needObject(v, path, problems) {
  if (!isObject(v)) {
    problems.push(`${path}: expected object`);
    return null;
  }
  return v;
}

function rejectUnknown(obj, keys, path, problems) {
  const allow = new Set(keys);
  for (const k of Object.keys(obj)) {
    if (!allow.has(k)) problems.push(`${path}.${k}: unknown key`);
  }
}

function num(v, path, problems, { min, max, exclusiveMin, exclusiveMax } = {}) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    problems.push(`${path}: expected finite number`);
    return null;
  }
  if (min != null && v < min) problems.push(`${path}: below ${min}`);
  if (max != null && v > max) problems.push(`${path}: above ${max}`);
  if (exclusiveMin != null && v <= exclusiveMin) problems.push(`${path}: must be > ${exclusiveMin}`);
  if (exclusiveMax != null && v >= exclusiveMax) problems.push(`${path}: must be < ${exclusiveMax}`);
  return v;
}

function int(v, path, problems, opts) {
  const n = num(v, path, problems, opts);
  if (n != null && !Number.isInteger(n)) problems.push(`${path}: expected integer`);
  return n;
}

function str(v, path, problems) {
  if (typeof v !== 'string' || v.trim() === '') {
    problems.push(`${path}: expected non-empty string`);
    return null;
  }
  return v;
}

function bool(v, path, problems) {
  if (typeof v !== 'boolean') {
    problems.push(`${path}: expected boolean`);
    return null;
  }
  return v;
}

function freeze(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    for (const x of Object.values(v)) freeze(x);
    Object.freeze(v);
  }
  return v;
}

export function validateConfig(input) {
  const problems = [];
  const root = needObject(input, 'config', problems);
  if (!root) throw new ConfigError(problems);
  rejectUnknown(root, ['signal', 'rebalance', 'trend', 'cost', 'universe', 'size', 'dsl', 'risk'], 'config', problems);

  const signal = needObject(root.signal, 'signal', problems);
  const rebalance = needObject(root.rebalance, 'rebalance', problems);
  const trend = needObject(root.trend, 'trend', problems);
  const cost = needObject(root.cost, 'cost', problems);
  const universe = needObject(root.universe, 'universe', problems);
  const size = needObject(root.size, 'size', problems);
  const dsl = needObject(root.dsl, 'dsl', problems);
  const risk = needObject(root.risk, 'risk', problems);

  const out = {};

  if (signal) {
    rejectUnknown(signal, ['source', 'path', 'url', 'maxAgeMs', 'clockSkewMs', 'horizonBars'], 'signal', problems);
    if (!SOURCES.has(signal.source)) problems.push('signal.source: expected file, http, or ipc');
    str(signal.path, 'signal.path', problems);
    str(signal.url, 'signal.url', problems);
    const maxAgeMs = int(signal.maxAgeMs, 'signal.maxAgeMs', problems, { min: 1 });
    const clockSkewMs = int(signal.clockSkewMs, 'signal.clockSkewMs', problems, { min: 0 });
    if (maxAgeMs != null && clockSkewMs != null && clockSkewMs >= maxAgeMs) {
      problems.push('signal.clockSkewMs: must be < maxAgeMs');
    }
    int(signal.horizonBars, 'signal.horizonBars', problems, { min: 1 });
    out.signal = {
      source: signal.source,
      path: signal.path,
      url: signal.url,
      maxAgeMs: signal.maxAgeMs,
      clockSkewMs: signal.clockSkewMs,
      horizonBars: signal.horizonBars,
    };
  }

  if (rebalance) {
    rejectUnknown(rebalance, ['intervalMs'], 'rebalance', problems);
    int(rebalance.intervalMs, 'rebalance.intervalMs', problems, { min: 1 });
    out.rebalance = { intervalMs: rebalance.intervalMs };
  }

  if (trend) {
    rejectUnknown(trend, ['enabled', 'emaSpan'], 'trend', problems);
    bool(trend.enabled, 'trend.enabled', problems);
    int(trend.emaSpan, 'trend.emaSpan', problems, { min: 2, max: 100_000 });
    out.trend = { enabled: trend.enabled, emaSpan: trend.emaSpan };
  }

  if (cost) {
    rejectUnknown(cost, ['invSkew', 'fundingIntervals'], 'cost', problems);
    num(cost.invSkew, 'cost.invSkew', problems, { min: 0, max: 1e6 });
    num(cost.fundingIntervals, 'cost.fundingIntervals', problems, { exclusiveMin: 0, max: 10_000 });
    out.cost = { invSkew: cost.invSkew, fundingIntervals: cost.fundingIntervals };
  }

  if (universe) {
    rejectUnknown(universe, ['books', 'bookOf', 'longFrac', 'shortFrac', 'minNames'], 'universe', problems);
    const books = [];
    if (!Array.isArray(universe.books) || universe.books.length === 0) {
      problems.push('universe.books: expected non-empty array');
    } else {
      const seen = new Set();
      for (let i = 0; i < universe.books.length; i++) {
        const b = universe.books[i];
        if (typeof b !== 'string' || b.trim() === '') {
          problems.push(`universe.books[${i}]: expected non-empty string`);
          continue;
        }
        if (seen.has(b)) problems.push(`universe.books: duplicate ${b}`);
        seen.add(b);
        books.push(b);
      }
    }
    const bookOf = {};
    if (!isObject(universe.bookOf)) {
      problems.push('universe.bookOf: expected object');
    } else {
      const allow = new Set(books);
      for (const [k, v] of Object.entries(universe.bookOf)) {
        if (k.trim() === '') problems.push('universe.bookOf: empty symbol');
        if (typeof v !== 'string' || !allow.has(v)) {
          problems.push(`universe.bookOf.${k}: not in universe.books`);
        } else {
          bookOf[k] = v;
        }
      }
    }
    const longFrac = num(universe.longFrac, 'universe.longFrac', problems, { exclusiveMin: 0, max: 1 });
    const shortFrac = num(universe.shortFrac, 'universe.shortFrac', problems, { exclusiveMin: 0, max: 1 });
    if (longFrac != null && shortFrac != null && longFrac + shortFrac > 1) {
      problems.push('universe: longFrac + shortFrac must be <= 1');
    }
    int(universe.minNames, 'universe.minNames', problems, { min: 2 });
    out.universe = {
      books,
      bookOf,
      longFrac: universe.longFrac,
      shortFrac: universe.shortFrac,
      minNames: universe.minNames,
    };
  }

  if (size) {
    rejectUnknown(size, ['targetVol', 'maxWeight', 'gross', 'barsPerYear', 'barsPerYearByBook'], 'size', problems);
    num(size.targetVol, 'size.targetVol', problems, { exclusiveMin: 0, max: 5 });
    num(size.maxWeight, 'size.maxWeight', problems, { exclusiveMin: 0, max: 1 });
    num(size.gross, 'size.gross', problems, { exclusiveMin: 0, max: 10 });
    num(size.barsPerYear, 'size.barsPerYear', problems, { exclusiveMin: 0 });
    const barsPerYearByBook = {};
    if (!isObject(size.barsPerYearByBook)) {
      problems.push('size.barsPerYearByBook: expected object');
    } else {
      const allow = new Set(out.universe?.books || []);
      for (const [k, v] of Object.entries(size.barsPerYearByBook)) {
        if (out.universe && !allow.has(k)) problems.push(`size.barsPerYearByBook.${k}: not in universe.books`);
        num(v, `size.barsPerYearByBook.${k}`, problems, { exclusiveMin: 0 });
        barsPerYearByBook[k] = v;
      }
    }
    out.size = {
      targetVol: size.targetVol,
      maxWeight: size.maxWeight,
      gross: size.gross,
      barsPerYear: size.barsPerYear,
      barsPerYearByBook,
    };
  }

  if (dsl) {
    rejectUnknown(dsl, ['hardStopRoe', 'armRoe', 'tiers'], 'dsl', problems);
    num(dsl.hardStopRoe, 'dsl.hardStopRoe', problems, { min: -10, exclusiveMax: 0 });
    const arm = num(dsl.armRoe, 'dsl.armRoe', problems, { exclusiveMin: 0, max: 10 });
    const tiers = [];
    if (!Array.isArray(dsl.tiers) || dsl.tiers.length === 0) {
      problems.push('dsl.tiers: expected non-empty array');
    } else {
      for (let i = 0; i < dsl.tiers.length; i++) {
        const t = dsl.tiers[i];
        const path = `dsl.tiers[${i}]`;
        if (!isObject(t)) {
          problems.push(`${path}: expected object`);
          continue;
        }
        rejectUnknown(t, ['minPeakRoe', 'lock'], path, problems);
        const minPeakRoe = num(t.minPeakRoe, `${path}.minPeakRoe`, problems, { min: 0, max: 10 });
        const lock = num(t.lock, `${path}.lock`, problems, { exclusiveMin: 0, max: 1 });
        if (i > 0 && tiers.length === i) {
          const prev = tiers[i - 1];
          if (minPeakRoe != null && minPeakRoe <= prev.minPeakRoe) {
            problems.push(`${path}.minPeakRoe: must increase`);
          }
          if (lock != null && lock <= prev.lock) {
            problems.push(`${path}.lock: must increase, a ratchet that loosens is not a ratchet`);
          }
        }
        tiers.push({ minPeakRoe: t.minPeakRoe, lock: t.lock });
      }
      if (arm != null && tiers.length > 0 && typeof tiers[0].minPeakRoe === 'number' && tiers[0].minPeakRoe > arm) {
        problems.push('dsl.tiers[0].minPeakRoe: must be <= armRoe so arming has a lock');
      }
    }
    out.dsl = { hardStopRoe: dsl.hardStopRoe, armRoe: dsl.armRoe, tiers };
  }

  if (risk) {
    rejectUnknown(risk, [
      'dailyLossHalt', 'drawdownHalt', 'maxEntriesPerDay',
      'consecutiveLosses', 'cooldownMs', 'maxHoldMs',
    ], 'risk', problems);
    num(risk.dailyLossHalt, 'risk.dailyLossHalt', problems, { exclusiveMin: 0, max: 1 });
    num(risk.drawdownHalt, 'risk.drawdownHalt', problems, { exclusiveMin: 0, max: 1 });
    int(risk.maxEntriesPerDay, 'risk.maxEntriesPerDay', problems, { min: 1, max: 10_000 });
    int(risk.consecutiveLosses, 'risk.consecutiveLosses', problems, { min: 1, max: 10_000 });
    int(risk.cooldownMs, 'risk.cooldownMs', problems, { min: 1 });
    int(risk.maxHoldMs, 'risk.maxHoldMs', problems, { min: 1 });
    out.risk = {
      dailyLossHalt: risk.dailyLossHalt,
      drawdownHalt: risk.drawdownHalt,
      maxEntriesPerDay: risk.maxEntriesPerDay,
      consecutiveLosses: risk.consecutiveLosses,
      cooldownMs: risk.cooldownMs,
      maxHoldMs: risk.maxHoldMs,
    };
  }

  if (problems.length) throw new ConfigError(problems);
  return freeze(structuredClone(out));
}

export function loadConfig(path) {
  return validateConfig(JSON.parse(readFileSync(path, 'utf8')));
}

export const DEFAULT_CONFIG = loadConfig(new URL('./default.json', import.meta.url));
