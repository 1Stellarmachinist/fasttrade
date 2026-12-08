// Cross-section, one book at a time. A crypto name is never ranked
// against an xyz name, and a book with fewer than minNames survivors is
// not a cross-section — those names are dropped rather than traded as a
// pair that isn't there.
//
// Long the strongest positive scores, short the weakest negative scores.
// A book that is all positive has no short. A name whose score is the
// wrong sign for the slot stays flat: "strongest" does not mean "least
// bad" if the least bad is still a negative expected return.
//
// Ties break on symbol, ascending, so the choice does not depend on the
// order the file happened to list them.

export function rankBooks(rows, { books, longFrac, shortFrac, minNames }) {
  const groups = new Map(books.map((b) => [b, []]));
  const dropped = [];
  for (const row of rows) {
    if (!groups.has(row.book)) {
      dropped.push({ symbol: row.symbol, book: row.book ?? null, reason: 'book' });
      continue;
    }
    groups.get(row.book).push(row);
  }

  const targets = [];
  for (const [book, group] of groups) {
    if (group.length < minNames) {
      for (const row of group) dropped.push({ symbol: row.symbol, book, reason: 'cross-section' });
      continue;
    }
    const sorted = group.slice().sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      if (a.symbol < b.symbol) return -1;
      if (a.symbol > b.symbol) return 1;
      return 0;
    });
    const nLong = Math.min(sorted.length, Math.max(1, Math.floor(sorted.length * longFrac)));
    const nShort = Math.min(sorted.length - nLong, Math.max(1, Math.floor(sorted.length * shortFrac)));

    const longSet = new Set();
    for (const row of sorted) {
      if (longSet.size >= nLong) break;
      if (row.score > 0) longSet.add(row.symbol);
    }
    const shortSet = new Set();
    for (let i = sorted.length - 1; i >= 0 && shortSet.size < nShort; i--) {
      const row = sorted[i];
      if (row.score < 0 && !longSet.has(row.symbol)) shortSet.add(row.symbol);
    }
    for (const row of sorted) {
      const side = longSet.has(row.symbol) ? 1 : shortSet.has(row.symbol) ? -1 : 0;
      targets.push({ ...row, book, side });
    }
  }
  return { targets, dropped };
}
