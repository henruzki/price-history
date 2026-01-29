import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { computeReferencePrice } from "../services/priceHistory.server";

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

function minorToMajorString(minor, decimals = 2) {
  if (minor === null || minor === undefined) return null;
  const negative = minor < 0n;
  const raw = (negative ? -minor : minor).toString();
  const padded = raw.padStart(decimals + 1, "0");
  const whole = padded.slice(0, -decimals);
  const frac = padded.slice(-decimals);
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

function moneyMetafieldValue(minor, currencyCode) {
  const amountString = minorToMajorString(minor);
  if (!amountString) return null;
  if (!currencyCode || currencyCode === "XXX") return null;

  // Shopify money metafields expect a JSON object with amount + currency_code.
  // The API error message requests a numeric amount.
  const amount = Number(amountString);
  if (!Number.isFinite(amount)) return null;
  return JSON.stringify({ amount, currency_code: currencyCode });
}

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
  if (!code) {
    throw new Error(
      `Shop currency missing from GraphQL response: ${JSON.stringify(json?.errors ?? json)}`,
    );
  }
  return String(code);
}

export const action = async ({ request }) => {
  let ctx;
  try {
    ctx = await authenticate.webhook(request);
  } catch (err) {
    const topic = request.headers.get("X-Shopify-Topic");
    const shop = request.headers.get("X-Shopify-Shop-Domain");
    const webhookId = request.headers.get("X-Shopify-Webhook-Id");
    const hasHmac = Boolean(request.headers.get("X-Shopify-Hmac-Sha256"));
    console.error("Webhook authentication failed", {
      topic,
      shop,
      webhookId,
      hasHmac,
    });
    throw err;
  }

  const { payload, session, admin, topic, shop } = ctx;
  console.log(`Received ${topic} webhook for ${shop}`);

  // If the app is already uninstalled or we can't authenticate, Shopify may not
  // provide a session. In that case, acknowledge to avoid retries.
  if (!session || !admin) return new Response();

  const shopSettings = await prisma.shopSettings.upsert({
    where: { shop },
    create: { shop, lookbackDays: 30, progressiveReductions: true },
    update: {},
  });

  let currencyCode = "XXX";
  try {
    currencyCode = await getShopCurrencyCode(admin);
  } catch (err) {
    // Don't fail the webhook just because currency lookup fails.
    console.error(err);
  }
  const productId = payload?.id;
  const productGid = productId ? `gid://shopify/Product/${productId}` : null;

  const variants = Array.isArray(payload?.variants) ? payload.variants : [];
  const now = new Date();

  async function setVariantMetafields(variantGid, data) {
    /** @type {Array<{ownerId: string, namespace: string, key: string, type: string, value: string}>} */
    const metafields = [];

    if (data.highestLegalBeforeMoney !== null) {
      metafields.push({
        ownerId: variantGid,
        namespace: "price_history",
        key: "highest_legal_before",
        type: "money",
        value: data.highestLegalBeforeMoney,
      });
    }

    // Nothing to update.
    if (metafields.length === 0) return;

    const res = await admin.graphql(
      `#graphql
        mutation PriceHistoryMetafieldsSet($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) {
            metafields {
              id
              namespace
              key
            }
            userErrors {
              field
              message
            }
          }
        }`,
      {
        variables: {
          metafields,
        },
      },
    );

    const json = await res.json();
    const errs = json?.data?.metafieldsSet?.userErrors;
    if (errs?.length) {
      console.error("MetafieldsSet userErrors", errs);
    }
  }

  for (const v of variants) {
    const variantId = v?.id;
    if (!variantId) continue;

    const variantGid = `gid://shopify/ProductVariant/${variantId}`;
    const recordedAt = v?.updated_at ? new Date(v.updated_at) : payload?.updated_at ? new Date(payload.updated_at) : now;

    const priceMinor = parseMoneyToMinor(v?.price);
    if (priceMinor === null) continue;
    const compareAtPriceMinor = parseMoneyToMinor(v?.compare_at_price);

    const latest = await prisma.pricePoint.findFirst({
      where: { shop, variantGid, currencyCode },
      orderBy: [{ recordedAt: "desc" }, { createdAt: "desc" }],
    });

    const sameAsLatest =
      latest &&
      latest.priceMinor === priceMinor &&
      (latest.compareAtPriceMinor ?? null) === (compareAtPriceMinor ?? null);

    if (sameAsLatest) continue;

    const previousPriceMinor = latest?.priceMinor ?? null;

    await prisma.pricePoint.create({
      data: {
        shop,
        productGid,
        variantGid,
        currencyCode,
        priceMinor,
        compareAtPriceMinor,
        recordedAt,
        source: "PRODUCT_UPDATE_WEBHOOK",
      },
    });

    const override = await prisma.variantOverride.findUnique({
      where: {
        shop_variantGid_currencyCode: {
          shop,
          variantGid,
          currencyCode,
        },
      },
    });

    // If the merchant has set a manual override, keep publishing that value.
    if (override) {
      await setVariantMetafields(variantGid, {
        highestLegalBeforeMoney: moneyMetafieldValue(override.overridePriceMinor, currencyCode),
      });
      continue;
    }

    // Compute legal reference price and publish metafields.
    // Progressive reductions: keep the same reference price for successive
    // markdowns until price increases again.
    const activeSession = await prisma.reductionSession.findFirst({
      where: { shop, variantGid, currencyCode, endedAt: null },
      orderBy: [{ startedAt: "desc" }],
    });

    const isDecrease =
      previousPriceMinor !== null && priceMinor !== null && priceMinor < previousPriceMinor;
    const isIncrease =
      previousPriceMinor !== null && priceMinor !== null && priceMinor > previousPriceMinor;

    if (isIncrease && activeSession) {
      await prisma.reductionSession.update({
        where: { id: activeSession.id },
        data: { endedAt: recordedAt },
      });
    }

    let referencePriceMinor = activeSession?.referencePriceMinor ?? null;
    let referenceMethod = activeSession?.referenceMethod ?? null;
    let lookbackDays = shopSettings.lookbackDays;

    if (isDecrease) {
      const reuseActive = shopSettings.progressiveReductions && activeSession;
      if (!reuseActive) {
        const earliest = await prisma.pricePoint.findFirst({
          where: { shop, variantGid, currencyCode },
          orderBy: [{ recordedAt: "asc" }, { createdAt: "asc" }],
          select: { recordedAt: true },
        });

        const pointsForCalc = await prisma.pricePoint.findMany({
          where: {
            shop,
            variantGid,
            currencyCode,
            recordedAt: {
              lt: recordedAt,
              gte: new Date(recordedAt.getTime() - shopSettings.lookbackDays * 86400000),
            },
          },
          orderBy: [{ recordedAt: "asc" }, { createdAt: "asc" }],
        });

        const computed = computeReferencePrice(pointsForCalc, {
          currencyCode,
          reductionStartAt: recordedAt,
          variantIntroducedAt: earliest?.recordedAt ?? undefined,
          rules: {
            lookbackDays: shopSettings.lookbackDays,
            progressiveReductions: shopSettings.progressiveReductions,
          },
        });

        referencePriceMinor = computed.referencePriceMinor;
        referenceMethod = computed.referenceMethod;
        lookbackDays = computed.lookbackDays;

        // If we have no history (edge case), fall back to the previous price.
        if (referencePriceMinor === null && previousPriceMinor !== null) {
          referencePriceMinor = previousPriceMinor;
        }

        if (referencePriceMinor !== null) {
          await prisma.reductionSession.create({
            data: {
              shop,
              variantGid,
              currencyCode,
              startedAt: recordedAt,
              referencePriceMinor,
              referenceMethod: referenceMethod || "LOWEST_IN_LOOKBACK",
              lookbackDays,
            },
          });
        }
      }
    }

    await setVariantMetafields(variantGid, {
      highestLegalBeforeMoney: moneyMetafieldValue(referencePriceMinor, currencyCode),
    });
  }

  return new Response();
};
