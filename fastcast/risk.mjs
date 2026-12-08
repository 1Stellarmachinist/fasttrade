// Account-level risk for Fastcast. Separate from RiskGate in ../risk.mjs.
//
// RiskGate, once tripped, rejects every order including the flatten the
// halt exists to send. This machine does the opposite on the way out:
// entries stop, exits stay allowed. Drawdown is sticky until a human
// clear(). Daily loss lasts until the next UTC date. The entry cap and
// the loss cooldown are gates, not kill switches.
//
// The day boundary is UTC. An xyz cash session does not roll at 00:00 UTC;
// the halt will not line up with the equity close until a clock is passed in.
//
// Counts the spec names but does not: consecutive-loss cooldown has no
// count or duration in the spec. Defaults are 3 losing closes and one hour,
// both required keys in the config so they are visible.

export function sessionKey(now) {
  if (!Number.isFinite(now)) return null;
  return new Date(now).toISOString().slice(0, 10);
}

export class FastcastRisk {
  constructor(cfg, { equity, now }) {
    this.cfg = cfg;
    this.now = Number.isFinite(now) ? now : 0;
    this.equity = Number.isFinite(equity) ? equity : 0;
    this.peakEquity = this.equity;
    this.dayStartEquity = this.equity;
    this.dayKey = sessionKey(this.now);
    this.entriesToday = 0;
    this.consecutiveLosses = 0;
    this.cooldownUntil = 0;
    this.drawdownHalted = false;
    this.dailyHalted = false;
    this.state = 'open';
    this.reason = '';
    if (!(equity > 0)) this.drawdownHalted = true;
    this._refreshState(this.now);
  }

  mark(equity, now) {
    this.now = now;
    if (!Number.isFinite(equity)) {
      this.drawdownHalted = true;
      this._refreshState(now);
      return this.view();
    }
    this._rollDay(now, equity);
    this.equity = equity;
    if (equity > this.peakEquity) this.peakEquity = equity;
    const dd = this.peakEquity > 0 ? (this.peakEquity - equity) / this.peakEquity : 1;
    if (!(equity > 0) || dd >= this.cfg.drawdownHalt) this.drawdownHalted = true;
    const dayRoe = this.dayStartEquity > 0 ? (equity - this.dayStartEquity) / this.dayStartEquity : -1;
    if (dayRoe <= -this.cfg.dailyLossHalt) this.dailyHalted = true;
    this._refreshState(now);
    return this.view();
  }

  canEnter(now) {
    this._rollDay(now, this.equity);
    this._refreshState(now);
    if (this.drawdownHalted) return { ok: false, reason: 'drawdown' };
    if (this.dailyHalted) return { ok: false, reason: 'daily_loss' };
    if (Number.isFinite(now) && now < this.cooldownUntil) return { ok: false, reason: 'cooldown' };
    if (this.entriesToday >= this.cfg.maxEntriesPerDay) return { ok: false, reason: 'entries' };
    return { ok: true, reason: '' };
  }

  // Reserves a slot. A rejected send does not refund it: a retry loop
  // around a venue error would walk through the cap.
  noteEntry(now) {
    const gate = this.canEnter(now);
    if (!gate.ok) return gate;
    this.entriesToday += 1;
    return { ok: true, reason: '', entriesToday: this.entriesToday };
  }

  // pnl < 0 counts. pnl === 0 is a scratch and leaves the streak alone.
  // A non-finite close counts as a loss. The streak is not cleared when
  // the cooldown arms: after it expires, one more loss cools again,
  // because the streak was never broken by a winner.
  noteClose(pnl, now) {
    if (!Number.isFinite(pnl) || pnl < 0) this.consecutiveLosses += 1;
    else if (pnl > 0) this.consecutiveLosses = 0;
    if (this.consecutiveLosses >= this.cfg.consecutiveLosses && Number.isFinite(now)) {
      this.cooldownUntil = now + this.cfg.cooldownMs;
    }
    this._refreshState(now);
    return this.view();
  }

  // Unknown open time exits. A broken clock does not: NaN >= limit is
  // false, and flattening the book because `now` failed to parse is not
  // a timeout.
  timedOut(openedAt, now) {
    if (!Number.isFinite(now)) return false;
    if (!Number.isFinite(openedAt)) return true;
    return now - openedAt >= this.cfg.maxHoldMs;
  }

  allowsExit() {
    return true;
  }

  // Human reset of the sticky drawdown. Rebases the peak onto the equity
  // you pass, so the same trough does not immediately re-trip. Does not
  // forgive a daily loss that is still breached, and does not cancel a
  // cooldown that has not expired.
  clear(equity, now) {
    if (!Number.isFinite(equity) || !(equity > 0) || !Number.isFinite(now)) return this.view();
    this.drawdownHalted = false;
    this.peakEquity = equity;
    this.equity = equity;
    return this.mark(equity, now);
  }

  _rollDay(now, equity) {
    const key = sessionKey(now);
    if (key == null || key === this.dayKey) return;
    this.dayKey = key;
    this.dayStartEquity = equity;
    this.entriesToday = 0;
    this.dailyHalted = false;
  }

  _refreshState(now) {
    if (Number.isFinite(now)) this.now = now;
    if (this.drawdownHalted) {
      this.state = 'drawdown_halt';
      this.reason = 'drawdown';
      return;
    }
    if (this.dailyHalted) {
      this.state = 'daily_halt';
      this.reason = 'daily_loss';
      return;
    }
    if (Number.isFinite(this.now) && this.now < this.cooldownUntil) {
      this.state = 'cooldown';
      this.reason = 'cooldown';
      return;
    }
    this.state = 'open';
    this.reason = '';
  }

  view() {
    const peak = this.peakEquity;
    return {
      state: this.state,
      reason: this.reason,
      equity: this.equity,
      peakEquity: peak,
      dayStartEquity: this.dayStartEquity,
      dayKey: this.dayKey,
      entriesToday: this.entriesToday,
      consecutiveLosses: this.consecutiveLosses,
      cooldownUntil: this.cooldownUntil,
      drawdown: peak > 0 ? (peak - this.equity) / peak : 1,
      allowsExit: true,
    };
  }
}
