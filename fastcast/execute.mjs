// Order path. There isn't one.
//
// live/ is read-only by construction (live/README.md, live/feed.mjs).
// Nothing in this repo can place an order, and the simulator cannot
// express the orders the stop needs. Required types for a real adapter:
//
//   limit        rebalance entries and resizes (maker; the fee math in
//                fees.mjs is why this is not a market order)
//   market / ioc the hard stop, the ratchet, and the 7-day timeout.
//                A limit that joins the queue is not an exit at -15%.
//   reduce-only  an exit must not flip the position if it overfills
//
// Caps below are the repo as it is, not a wish. A test locks them so a
// later adapter that grows order entry has to say so here.

export const REQUIRED_ORDER_TYPES = Object.freeze(['limit', 'market', 'ioc', 'reduce-only']);

const noLive = {
  liveOrderEntry: false,
  limit: false,
  market: false,
  ioc: false,
  reduceOnly: false,
  stop: false,
  funding: false,
};

export const VENUE_CAPS = Object.freeze({
  coinbase: Object.freeze({ ...noLive, book: 'crypto', adapter: 'live/feed.mjs' }),
  kraken: Object.freeze({ ...noLive, book: 'crypto', adapter: 'live/venues.mjs' }),
  okx: Object.freeze({ ...noLive, book: 'crypto', adapter: 'live/venues.mjs' }),
  polymarket: Object.freeze({ ...noLive, book: null, adapter: 'live/venues.mjs' }),
  kalshi: Object.freeze({ ...noLive, book: null, adapter: 'live/venues.mjs' }),
  xyz: Object.freeze({ ...noLive, book: 'xyz', adapter: null }),
  // Passive limit, one per side, after latency and queue. No market, no
  // IOC, no stop, no reduce-only, no order timestamp for the 7-day timeout.
  sim: Object.freeze({
    liveOrderEntry: false,
    limit: true,
    market: false,
    ioc: false,
    reduceOnly: false,
    stop: false,
    funding: false,
    onePerSide: true,
    queue: true,
    book: null,
    adapter: 'exchange.mjs',
  }),
});

export class NullExecution {
  constructor() {
    this.rejected = [];
  }

  submit(order) {
    const res = { ok: false, reason: 'no-order-entry', order };
    this.rejected.push(res);
    return res;
  }

  capabilities() {
    return {
      orderEntry: false,
      types: [],
      required: REQUIRED_ORDER_TYPES,
      venues: VENUE_CAPS,
    };
  }
}
