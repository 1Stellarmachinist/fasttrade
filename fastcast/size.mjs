// Vol target. w = clip(targetVol / annualised sigma, maxWeight), signed
// by the cross-section, then scaled down if gross exposure exceeds the cap.
//
// Per-bar sigma is annualised with the book's barsPerYear. Volcast's
// ann_vol is daily-bar annualisation (sqrt(252 / horizon)); using it for
// a 15-minute book mis-sizes. It is a fallback only, and it warns.
// Missing vol sizes to zero and says why. A NaN sigma that silently
// becomes a zero position is the bug Volcast already fixed once; the
// reason is the part that must not be silent.

export function annualVol(row, cfg) {
  if (Number.isFinite(row.sigma) && row.sigma > 0) {
    const bpy = cfg.barsPerYearByBook[row.book] ?? cfg.barsPerYear;
    return { ann: row.sigma * Math.sqrt(bpy), source: 'sigma' };
  }
  if (Number.isFinite(row.annVol) && row.annVol > 0) {
    return { ann: row.annVol, source: 'ann_vol' };
  }
  return null;
}

export function sizeTargets(rows, cfg, warnings = []) {
  const sized = [];
  for (const row of rows) {
    if (row.side === 0) {
      sized.push({ ...row, weight: 0, annVolUsed: null, volSource: null });
      continue;
    }
    const vol = annualVol(row, cfg);
    if (!vol) {
      sized.push({ ...row, weight: 0, annVolUsed: null, volSource: null, reason: 'vol' });
      warnings.push(`vol:${row.symbol}`);
      continue;
    }
    if (vol.source === 'ann_vol') warnings.push(`ann-vol-unscaled:${row.symbol}`);
    const clipped = Math.min(cfg.maxWeight, cfg.targetVol / vol.ann);
    sized.push({
      ...row,
      weight: row.side * clipped,
      annVolUsed: vol.ann,
      volSource: vol.source,
    });
  }
  let gross = 0;
  for (const row of sized) gross += Math.abs(row.weight);
  if (gross > cfg.gross && gross > 0) {
    const scale = cfg.gross / gross;
    for (const row of sized) row.weight *= scale;
  }
  return sized;
}
