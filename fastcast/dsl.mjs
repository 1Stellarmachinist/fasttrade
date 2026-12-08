// Two-phase stop on a single position.
//
// Phase 1, until the peak return on equity reaches armRoe (+8%): a hard
// stop at hardStopRoe (-15%). Nothing is locked on the way up. A trade
// that is merely green has the same stop it had at entry.
//
// Phase 2, once that peak is touched: a ratchet. Each tier locks a larger
// fraction of the peak gain (default five tiers, 30% up to 85%). The stop
// is peakRoe * lock, and it only moves up. Giving the gain back through
// that level exits. A later print that does not make a new high does not
// step the tier back down.
//
// ROE is pnl / entry notional: side * (mark - entry) / entry. That is not
// the venue's margin ROE on a perp. Pass `roe` when the venue's own figure
// is the one the stop is written against; a price-change ratio on an
// inverse contract will stop at the wrong time.
//
// The peak is whatever this object has been shown. A -15% print between
// marks is invisible. Mark on the book loop, not on the 15-minute rebalance.

export function sideSign(side) {
  if (side === 1 || side === 'long' || side === 'buy') return 1;
  if (side === -1 || side === 'short' || side === 'sell') return -1;
  return 0;
}

export function positionRoe(p) {
  if (p && Number.isFinite(p.roe)) return p.roe;
  const sign = p ? sideSign(p.side) : 0;
  if (sign === 0 || !(p.entry > 0) || !Number.isFinite(p.mark)) return NaN;
  return sign * (p.mark - p.entry) / p.entry;
}

export class DslPosition {
  constructor(dslCfg, openedAt = 0) {
    this.cfg = dslCfg;
    this.openedAt = openedAt;
    this.peakRoe = 0;
    this.stopRoe = dslCfg.hardStopRoe;
    this.phase = 'hard';
    this.tier = -1;
    this.lock = 0;
    this.exited = false;
    this.reason = '';
  }

  update(roe) {
    if (this.exited) return this.view();
    if (!Number.isFinite(roe)) {
      this.exited = true;
      this.reason = 'nonfinite';
      return this.view();
    }
    if (roe > this.peakRoe) this.peakRoe = roe;
    this._ratchet();
    if (roe <= this.stopRoe) {
      this.exited = true;
      this.reason = this.phase === 'ratchet' ? 'ratchet' : 'hard_stop';
    }
    return this.view();
  }

  _ratchet() {
    const { armRoe, tiers, hardStopRoe } = this.cfg;
    if (this.peakRoe < armRoe) {
      this.phase = 'hard';
      this.tier = -1;
      this.lock = 0;
      this.stopRoe = hardStopRoe;
      return;
    }
    this.phase = 'ratchet';
    let idx = 0;
    for (let i = 0; i < tiers.length; i++) {
      if (this.peakRoe >= tiers[i].minPeakRoe) idx = i;
    }
    const lock = tiers[idx].lock;
    // max() so a bad tier table cannot loosen a stop we already published.
    // The hard stop is negative, so once armed the locked gain is the stop.
    this.stopRoe = Math.max(this.stopRoe, hardStopRoe, this.peakRoe * lock);
    this.tier = idx;
    this.lock = lock;
  }

  view() {
    return {
      phase: this.phase,
      peakRoe: this.peakRoe,
      tier: this.tier,
      lock: this.lock,
      stopRoe: this.stopRoe,
      exit: this.exited,
      reason: this.reason,
      openedAt: this.openedAt,
    };
  }
}
