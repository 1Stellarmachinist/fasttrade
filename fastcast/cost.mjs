// Cost filter in front of the cross-section.
//
// Inventory skew is the maker's reservation price (strategy.mjs): fair
// minus invSkew ticks per unit of position. Converted to a return it is
// small — one tick on a $100 name is 1bp — because that is the maker's
// unit, and a second skew in return space would be a different model.
//
// A funding penalty does not exist in this repo. Live adapters publish
// makerBps and a spot ticker; none of them publish a funding rate. When
// the instrument is a perp and the caller supplies a rate, charge it.
// Positive funding is paid by the long and received by the short. A spot
// ignores a rate even if one is sitting on the row. A perp with no rate
// is rejected: trading it as if funding were zero is how the cost
// disappears.
//
// An adverse-entry filter does not exist either. sim.mjs records
// post-fill markout; it does not block the order. The pre-trade form of
// that discipline is the hurdle below: maker fee (the number
// live/venues.mjs publishes) plus half the spread, which is the adverse
// selection you cross or give up. Missing fee or spread rejects. Exactly
// clearing the hurdle rejects — a trade that pays the cost and nothing
// else is not a trade.

import { reservationPrice } from '../strategy.mjs';

export function inventoryReturnLean({ price, tick, pos, invSkew }) {
  if (!pos) return 0;
  if (!(price > 0) || !(tick > 0) || !Number.isFinite(invSkew)) return null;
  const fair = price / tick;
  const reserved = reservationPrice(fair, pos, invSkew);
  return ((reserved - fair) * tick) / price;
}

// Return units the position pays. Positive fundingRate => longs pay.
// Null when the inputs are unusable; the caller decides if that is fatal.
export function fundingPenalty({ fundingRate, side, intervals }) {
  if (!Number.isFinite(fundingRate) || !Number.isFinite(intervals)) return null;
  if (side !== 1 && side !== -1) return null;
  return side * fundingRate * intervals;
}

// Round-trip hurdle in return units.
export function entryHurdle({ makerBps, spreadBps }) {
  if (!Number.isFinite(makerBps) || makerBps < 0) return null;
  if (!Number.isFinite(spreadBps) || spreadBps < 0) return null;
  return (makerBps + spreadBps / 2) / 10_000;
}

export function applyCost({
  mu, price, tick, pos = 0, invSkew = 0, kind = 'spot',
  fundingRate, intervals = 1, makerBps, spreadBps,
}) {
  if (!Number.isFinite(mu)) return { ok: false, reason: 'nonfinite', mu: NaN };
  const lean = inventoryReturnLean({ price, tick, pos, invSkew });
  if (lean == null) return { ok: false, reason: 'skew', mu };
  const adj = mu + lean;
  const side = Math.sign(adj);
  if (side === 0) return { ok: false, reason: 'cost', mu: adj, side: 0 };

  let paid = 0;
  if (kind === 'perp') {
    const pen = fundingPenalty({ fundingRate, side, intervals });
    if (pen == null) return { ok: false, reason: 'funding', mu: adj, side };
    paid = pen;
  }

  // positionEdge is the signed trade's net expected return. score is back
  // in asset space so the cross-section can sort it: higher wants to be
  // long, lower wants to be short. Funding the position receives pushes
  // the score further that way. Funding large enough to eat the edge
  // rejects; it does not flip the model's sign.
  const positionEdge = side * adj - paid;
  const hurdle = entryHurdle({ makerBps, spreadBps });
  if (hurdle == null) return { ok: false, reason: 'fee', mu: adj, side };
  if (!(positionEdge > hurdle)) {
    return { ok: false, reason: 'cost', mu: adj, side, positionEdge, hurdle, lean, funding: paid };
  }
  return {
    ok: true,
    reason: '',
    mu: side * positionEdge,
    side,
    positionEdge,
    hurdle,
    lean,
    funding: paid,
  };
}
