import prisma from "../db.server";

async function getShopCurrencyCode(admin) {
  const res = await admin.graphql(
    `#graphql
      query PriceHistoryShopCurrency {
        shop {
          currencyCode
        }
      }`,
  );

  const json = await res.json();
  const code = json?.data?.shop?.currencyCode;
  if (!code) throw new Error("Could not read shop currency");
  return String(code);
}

function parseMoneyToMinor(amount, decimals = 2) {
  if (amount === null || amount === undefined) return null;
  const s = String(amount).trim();
  if (!s) return null;

  const negative = s.startsWith("-");
  const raw = negative ? s.slice(1) : s;
  const [wholeRaw, fracRaw = ""] = raw.split(".");
  const whole = wholeRaw.replace(/[^0-9]/g, "") || "0";
  const frac = fracRaw.replace(/[^0-9]/g, "").padEnd(decimals, "0").slice(0, decimals);
  const minorStr = `${whole}${frac}`.replace(/^0+(?=\d)/, "") || "0";
  const minor = BigInt(minorStr);
  return negative ? -minor : minor;
}

/**
 * Records current variant prices on install so the first markdown can compute
 * a 30-day lookback reference.
 *
 * This is intentionally incremental (cursor-based) to avoid long afterAuth runs.
 */
export async function runInitialBackfill({ shop, admin, maxVariants = 250 }) {
  const state = await prisma.initialBackfill.upsert({
    where: { shop },
    create: { shop },
    update: {},
  });

  if (state.completedAt) return { ok: true, completed: true, processed: 0 };

  const currencyCode = await getShopCurrencyCode(admin);

  let processed = 0;
  let cursor = state.cursor || null;

  try {
    while (processed < maxVariants) {
      const res = await admin.graphql(
        `#graphql
          query PriceHistoryBackfillVariants($after: String) {
            productVariants(first: 100, after: $after) {
              edges {
                cursor
                node {
                  id
                  updatedAt
                  price
                  compareAtPrice
                  product {
                    id
                  }
                }
              }
              pageInfo {
                hasNextPage
                endCursor
              }
            }
          }`,
        { variables: { after: cursor } },
      );

      const json = await res.json();
      const conn = json?.data?.productVariants;
      const edges = conn?.edges ?? [];

      for (const e of edges) {
        if (processed >= maxVariants) break;
        const n = e?.node;
        if (!n?.id) continue;

        const variantGid = n.id;
        const productGid = n.product?.id ?? null;
        const recordedAt = n.updatedAt ? new Date(n.updatedAt) : new Date();

        const existing = await prisma.pricePoint.findFirst({
          where: { shop, variantGid, currencyCode },
          select: { id: true },
        });
        if (existing) {
          processed += 1;
          cursor = e.cursor;
          continue;
        }

        const priceMinor = parseMoneyToMinor(n.price);
        if (priceMinor === null) {
          processed += 1;
          cursor = e.cursor;
          continue;
        }

        const compareAtPriceMinor = parseMoneyToMinor(n.compareAtPrice);

        await prisma.pricePoint.create({
          data: {
            shop,
            productGid,
            variantGid,
            currencyCode,
            priceMinor,
            compareAtPriceMinor,
            recordedAt,
            source: "BACKFILL",
          },
        });

        processed += 1;
        cursor = e.cursor;
      }

      const hasNextPage = Boolean(conn?.pageInfo?.hasNextPage);
      const endCursor = conn?.pageInfo?.endCursor ?? null;

      if (!hasNextPage || !endCursor) {
        await prisma.initialBackfill.update({
          where: { shop },
          data: {
            cursor: null,
            processedCount: { increment: processed },
            completedAt: new Date(),
            lastError: null,
          },
        });
        return { ok: true, completed: true, processed };
      }

      cursor = endCursor;
      await prisma.initialBackfill.update({
        where: { shop },
        data: {
          cursor,
          processedCount: { increment: processed },
          lastError: null,
        },
      });

      // Continue paging until maxVariants.
    }

    await prisma.initialBackfill.update({
      where: { shop },
      data: {
        cursor,
        processedCount: { increment: processed },
        lastError: null,
      },
    });

    return { ok: true, completed: false, processed };
  } catch (err) {
    await prisma.initialBackfill.update({
      where: { shop },
      data: {
        cursor,
        lastError: String(err?.message || err),
      },
    });
    throw err;
  }
}
