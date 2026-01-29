/**
 * Price history + reference price calculations.
 *
 * All prices are integer minor units (e.g. cents) with a currencyCode.
 */

/**
 * @typedef {{
 *   recordedAt: Date,
 *   priceMinor: bigint,
 *   currencyCode: string,
 * }} PricePointLike
 */

/**
 * @typedef {{
 *   lookbackDays: number,
 *   progressiveReductions: boolean,
 * }} ShopPricingRules
 */

function asDate(value) {
  if (value instanceof Date) return value;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: ${value}`);
  return d;
}

function daysAgo(now, days) {
  const ms = days * 24 * 60 * 60 * 1000;
  return new Date(now.getTime() - ms);
}

/**
 * Returns the minimum price in [windowStart, windowEnd).
 *
 * @param {PricePointLike[]} points
 * @param {{ windowStart: Date, windowEnd: Date, currencyCode: string }} args
 */
export function minPriceInWindow(points, { windowStart, windowEnd, currencyCode }) {
  const start = asDate(windowStart);
  const end = asDate(windowEnd);

  let min = null;
  for (const p of points) {
    if (p.currencyCode !== currencyCode) continue;
    const t = asDate(p.recordedAt).getTime();
    if (t < start.getTime() || t >= end.getTime()) continue;
    if (min === null || p.priceMinor < min) min = p.priceMinor;
  }
  return min;
}

/**
 * Computes the legal reference price at the moment a reduction starts.
 *
 * v1 rule: lowest price in the last N days before reductionStartAt.
 * If the variant was introduced less than N days ago, use lowest since introduction.
 *
 * @param {PricePointLike[]} points
 * @param {{
 *   currencyCode: string,
 *   reductionStartAt: Date,
 *   variantIntroducedAt?: Date,
 *   rules: ShopPricingRules,
 * }} args
 */
export function computeReferencePrice(points, { currencyCode, reductionStartAt, variantIntroducedAt, rules }) {
  const end = asDate(reductionStartAt);
  const lookbackDays = Math.max(1, Number(rules.lookbackDays || 30));
  const lookbackStart = daysAgo(end, lookbackDays);

  const introducedAt = variantIntroducedAt ? asDate(variantIntroducedAt) : null;
  const windowStart = introducedAt && introducedAt > lookbackStart ? introducedAt : lookbackStart;

  const min = minPriceInWindow(points, {
    windowStart,
    windowEnd: end,
    currencyCode,
  });

  if (min === null) {
    return {
      referencePriceMinor: null,
      referenceMethod: introducedAt && introducedAt > lookbackStart ? "LOWEST_SINCE_INTRODUCTION" : "LOWEST_IN_LOOKBACK",
      windowStart,
      windowEnd: end,
      lookbackDays,
    };
  }

  return {
    referencePriceMinor: min,
    referenceMethod: introducedAt && introducedAt > lookbackStart ? "LOWEST_SINCE_INTRODUCTION" : "LOWEST_IN_LOOKBACK",
    windowStart,
    windowEnd: end,
    lookbackDays,
  };
}

/**
 * Convenience: the "highest legal before" price equals the computed reference price.
 */
export function computeHighestLegalBeforePrice(points, args) {
  return computeReferencePrice(points, args).referencePriceMinor;
}
