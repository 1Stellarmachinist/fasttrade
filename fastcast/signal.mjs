// Forecast input. The model does not run here.
//
// Volcast (https://github.com/1Stellarmachinist/volcast) is the producer.
// What it emits today, from volcast/forecast.py Forecast.as_row and
// GET /api/market/forecast (ForecastResponse in volcast/api/schemas.py):
//
//   { as_of, engine, horizon,
//     rows: [{ ticker, sigma, sigma_h, mu, ann_vol, engine, horizon }] }
//
// engine is "drift" or "chronos". "chronos" is Chronos-2 on univariate
// log-returns, not Chronos-3, and not a multivariate model of realised
// vol, funding, and calendar covariates. mu is a horizon return. There is
// no predicted close, no book tag, and no file export — the CLI prints a
// table. ann_vol is sigma_h * sqrt(252 / horizon): daily-bar annualisation.
//
// The best seam is a file drop of that JSON, plus the fields Chronos-3
// needs (book, pred_close, bar_ms, covariates), written by renaming a
// temp file onto `signal.path`. Read it at the rebalance, not inside the
// maker loop.
//
//   1. Chronos on CPU is minutes per forecast (Volcast README). The JS
//      process must not block the book loop on inference, and it must not
//      block a rebalance on an HTTP call that is still computing. A file
//      is either a finished forecast or it is stale, and stale is refused.
//   2. The HTTP route already has the schema, but it caps the universe at
//      30 names, defaults to drift, and refuses chronos unless
//      VOLCAST_ALLOW_CHRONOS=1. A file can carry Chronos-3 rows before
//      that route learns book, pred_close, and bar size.
//   3. IPC (newline-delimited JSON) is the same payload without a disk
//      hop. A 15-minute strategy does not need it, and a restart drops
//      the last frame unless the producer also wrote it down — which is
//      the file.
//
// HTTP is the same parser, for a host that can answer inside the window.
// Expected return (`mu`) is the signal. If mu is absent and pred_close
// and spot are present, mu = (pred_close - spot) / spot. If both are
// present, mu wins: it is what the model claims.

import { readFileSync } from 'node:fs';

export const RECOMMENDED_SEAM = 'file';

function finite(v) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

function parseTime(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

export function normalizeRow(row, { books, bookOf }) {
  if (row == null || typeof row !== 'object' || Array.isArray(row)) {
    return { ok: false, reason: 'shape' };
  }
  const symbol = String(row.ticker ?? row.symbol ?? '').trim();
  if (!symbol) return { ok: false, reason: 'symbol' };

  let mu = finite(row.mu);
  let muSource = 'mu';
  const pred = finite(row.predClose ?? row.pred_close);
  const spot = finite(row.spot);
  if (mu == null && pred != null && spot != null && spot > 0) {
    mu = (pred - spot) / spot;
    muSource = 'pred_close';
  }
  if (mu == null) return { ok: false, reason: 'mu', symbol };

  const book = (typeof row.book === 'string' && row.book) || bookOf[symbol] || null;
  if (!book || !books.includes(book)) return { ok: false, reason: 'book', symbol };

  const covariates = row.covariates != null && typeof row.covariates === 'object' && !Array.isArray(row.covariates)
    ? row.covariates
    : null;

  return {
    ok: true,
    symbol,
    book,
    mu,
    muSource,
    sigma: finite(row.sigma),
    sigmaH: finite(row.sigma_h ?? row.sigmaH),
    annVol: finite(row.ann_vol ?? row.annVol),
    horizon: finite(row.horizon),
    engine: typeof row.engine === 'string' ? row.engine : null,
    venue: typeof row.venue === 'string' ? row.venue : null,
    kind: row.kind === 'perp' || row.kind === 'spot' ? row.kind : null,
    predClose: pred,
    spot,
    covariates,
  };
}

// opts: { maxAgeMs, clockSkewMs, horizonBars, books, bookOf, expectedBarMs }
export function parseSnapshot(raw, now, opts) {
  const empty = { ok: false, rows: [], rejected: [], warnings: [], asOf: null, engine: null, horizon: null, barMs: null };
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...empty, reason: 'shape' };
  }
  if (!Number.isFinite(now)) return { ...empty, reason: 'clock' };

  const asOf = parseTime(raw.as_of ?? raw.asOf);
  if (asOf == null) return { ...empty, reason: 'as_of' };
  if (asOf > now + opts.clockSkewMs) return { ...empty, reason: 'clock', asOf };
  if (now - asOf > opts.maxAgeMs) return { ...empty, reason: 'stale', asOf };

  if (!Array.isArray(raw.rows)) return { ...empty, reason: 'rows', asOf };

  const warnings = [];
  const engine = typeof raw.engine === 'string' ? raw.engine : null;
  if (engine && engine !== 'chronos-3') warnings.push(`engine:${engine}`);
  const barMs = finite(raw.bar_ms ?? raw.barMs);
  if (barMs == null) warnings.push('bar-unspecified');
  else if (opts.expectedBarMs != null && barMs !== opts.expectedBarMs) warnings.push('bar-mismatch');

  const horizon = finite(raw.horizon);
  const rows = [];
  const rejected = [];
  for (const row of raw.rows) {
    const n = normalizeRow(row, opts);
    if (!n.ok) {
      rejected.push({ symbol: n.symbol || null, reason: n.reason });
      continue;
    }
    if (n.horizon != null && opts.horizonBars != null && n.horizon !== opts.horizonBars) {
      warnings.push(`horizon:${n.symbol}`);
    }
    rows.push(n);
  }
  if (rows.length === 0) {
    return { ok: false, reason: 'empty', rows, rejected, warnings, asOf, engine, horizon, barMs };
  }
  return { ok: true, reason: '', rows, rejected, warnings, asOf, engine, horizon, barMs };
}

export function snapshotOpts(config) {
  return {
    maxAgeMs: config.signal.maxAgeMs,
    clockSkewMs: config.signal.clockSkewMs,
    horizonBars: config.signal.horizonBars,
    books: config.universe.books,
    bookOf: config.universe.bookOf,
    expectedBarMs: config.rebalance.intervalMs,
  };
}

export class FileForecastSource {
  constructor({ path, readFile } = {}) {
    this.path = path;
    this.readFile = readFile ?? ((p) => readFileSync(p, 'utf8'));
  }

  read(now, opts) {
    let text;
    try {
      text = this.readFile(this.path);
    } catch (e) {
      return { ok: false, reason: 'io', rows: [], rejected: [], warnings: [], asOf: null, detail: e.message };
    }
    try {
      return parseSnapshot(JSON.parse(text), now, opts);
    } catch (e) {
      return { ok: false, reason: 'json', rows: [], rejected: [], warnings: [], asOf: null, detail: e.message };
    }
  }
}

export class HttpForecastSource {
  constructor({ url, fetchImpl, timeoutMs = 5000 } = {}) {
    this.url = url;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async read(now, opts) {
    const fetchImpl = this.fetchImpl ?? globalThis.fetch;
    let res;
    try {
      res = await fetchImpl(this.url, { signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      return { ok: false, reason: 'io', rows: [], rejected: [], warnings: [], asOf: null, detail: e.message };
    }
    if (!res.ok) {
      return { ok: false, reason: 'http', status: res.status, rows: [], rejected: [], warnings: [], asOf: null };
    }
    try {
      return parseSnapshot(await res.json(), now, opts);
    } catch (e) {
      return { ok: false, reason: 'json', rows: [], rejected: [], warnings: [], asOf: null, detail: e.message };
    }
  }
}

// Newline-delimited JSON. A partial trailing line is held. A line that
// does not parse throws: keeping the previous frame after a corrupt one
// would trade a forecast we just failed to read.
export class IpcForecastSource {
  constructor() {
    this.buf = '';
    this.latest = null;
  }

  ingest(chunk) {
    this.buf += chunk;
    const lines = this.buf.split('\n');
    this.buf = lines.pop();
    let n = 0;
    for (const line of lines) {
      if (line.trim() === '') continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (e) {
        this.latest = null;
        throw e;
      }
      this.latest = parsed;
      n += 1;
    }
    return n;
  }

  read(now, opts) {
    if (this.latest == null) {
      return { ok: false, reason: 'empty', rows: [], rejected: [], warnings: [], asOf: null };
    }
    return parseSnapshot(this.latest, now, opts);
  }
}

export function createForecastSource(config) {
  const s = config.signal;
  if (s.source === 'file') return new FileForecastSource({ path: s.path });
  if (s.source === 'http') return new HttpForecastSource({ url: s.url });
  if (s.source === 'ipc') return new IpcForecastSource();
  throw new Error(`unknown forecast source ${s.source}`);
}
