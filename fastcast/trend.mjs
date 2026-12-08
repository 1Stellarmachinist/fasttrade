// EMA trend gate. The span is in samples the caller feeds via update(),
// not in wall-clock time. Fed once per 15-minute rebalance, the default
// span of 48 is 12 hours. Fed on every book tick, it is 48 ticks, which
// is a different gate. Fastcast.observe() is the feed.
//
// Seeded with the SMA of the first `span` finite positive prices. Until
// that seed exists the gate is not ready, and an unready gate is not a
// trend: the strategy may not open, and it may not flatten a position
// just because the average has not started.

export class EmaGate {
  constructor(span) {
    this.span = span;
    this.alpha = 2 / (span + 1);
    this.n = 0;
    this.seed = 0;
    this.value = NaN;
    this.ready = false;
    this.trend = 0;
  }

  update(price) {
    if (!(price > 0)) return this.last();
    this.n += 1;
    if (this.n < this.span) {
      this.seed += price;
      this.ready = false;
      this.trend = 0;
      this.value = NaN;
      return this.last();
    }
    if (this.n === this.span) {
      this.seed += price;
      this.value = this.seed / this.span;
    } else {
      this.value = this.alpha * price + (1 - this.alpha) * this.value;
    }
    this.ready = true;
    this.trend = price > this.value ? 1 : price < this.value ? -1 : 0;
    return this.last();
  }

  last() {
    return { ready: this.ready, trend: this.trend, value: this.value, n: this.n };
  }
}
