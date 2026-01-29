import prisma from "../db.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { Form, useActionData, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";

function formatMinor(minorString) {
  const negative = minorString.startsWith("-");
  const raw = negative ? minorString.slice(1) : minorString;
  const padded = raw.padStart(3, "0");
  const whole = padded.slice(0, -2);
  const frac = padded.slice(-2);
  return `${negative ? "-" : ""}${whole}.${frac}`;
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

function gidTail(gid) {
  const parts = String(gid || "").split("/");
  return parts[parts.length - 1] || gid;
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 86400000);
}

function daysBetween(a, b) {
  const ms = b.getTime() - a.getTime();
  return Math.round(ms / 86400000);
}

async function fetchVariantLabels(admin, variantGids) {
  const out = new Map();
  const ids = [...new Set(variantGids)].filter(Boolean);

  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const res = await admin.graphql(
      `#graphql
        query PriceHistoryVariantNodes($ids: [ID!]!) {
          nodes(ids: $ids) {
            __typename
            ... on ProductVariant {
              id
              title
              product {
                id
                title
              }
            }
          }
        }`,
      { variables: { ids: chunk } },
    );
    const json = await res.json();
    const nodes = json?.data?.nodes ?? [];
    for (const n of nodes) {
      if (!n || n.__typename !== "ProductVariant") continue;
      out.set(n.id, {
        variantTitle: n.title,
        productId: n.product?.id ?? null,
        productTitle: n.product?.title ?? null,
      });
    }
  }

  return out;
}

async function getVariantMetafieldId(admin, variantGid) {
  const res = await admin.graphql(
    `#graphql
      query PriceHistoryVariantMetafield($id: ID!) {
        node(id: $id) {
          __typename
          ... on ProductVariant {
            metafield(namespace: "price_history", key: "highest_legal_before") {
              id
            }
          }
        }
      }`,
    { variables: { id: variantGid } },
  );
  const json = await res.json();
  return json?.data?.node?.metafield?.id ?? null;
}

async function deleteVariantMetafield(admin, variantGid) {
  const metafieldId = await getVariantMetafieldId(admin, variantGid);
  if (!metafieldId) return;

  await admin.graphql(
    `#graphql
      mutation PriceHistoryMetafieldDelete($input: MetafieldDeleteInput!) {
        metafieldDelete(input: $input) {
          deletedId
          userErrors {
            field
            message
          }
        }
      }`,
    { variables: { input: { id: metafieldId } } },
  );
}

function moneyMetafieldValue(minor, currencyCode) {
  if (minor === null || minor === undefined) return null;
  const negative = minor < 0n;
  const raw = (negative ? -minor : minor).toString();
  const padded = raw.padStart(3, "0");
  const whole = padded.slice(0, -2);
  const frac = padded.slice(-2);
  const amount = Number(`${negative ? "-" : ""}${whole}.${frac}`);
  if (!Number.isFinite(amount)) return null;
  return JSON.stringify({ amount, currency_code: currencyCode });
}

async function setVariantHighestLegalBefore(admin, variantGid, currencyCode, priceMinor) {
  if (priceMinor === null) {
    await deleteVariantMetafield(admin, variantGid);
    return;
  }
  const value = moneyMetafieldValue(priceMinor, currencyCode);
  if (!value) return;

  const res = await admin.graphql(
    `#graphql
      mutation PriceHistoryMetafieldsSet($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          userErrors {
            field
            message
          }
        }
      }`,
    {
      variables: {
        metafields: [
          {
            ownerId: variantGid,
            namespace: "price_history",
            key: "highest_legal_before",
            type: "money",
            value,
          },
        ],
      },
    },
  );
  const json = await res.json();
  const errs = json?.data?.metafieldsSet?.userErrors;
  if (errs?.length) console.error("MetafieldsSet userErrors", errs);
}

async function computeReferenceFloorExpiresAt({ prismaClient, shop, variantGid, currencyCode, startedAt, referencePriceMinor, lookbackDays }) {
  const windowStart = new Date(startedAt.getTime() - lookbackDays * 86400000);
  const lastOccurrence = await prismaClient.pricePoint.findFirst({
    where: {
      shop,
      variantGid,
      currencyCode,
      recordedAt: { gte: windowStart, lt: startedAt },
      priceMinor: referencePriceMinor,
    },
    orderBy: [{ recordedAt: "desc" }, { createdAt: "desc" }],
    select: { recordedAt: true },
  });
  if (!lastOccurrence?.recordedAt) return null;
  return addDays(lastOccurrence.recordedAt, lookbackDays);
}

export const action = async ({ request }) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;

  const form = await request.formData();
  const intent = String(form.get("intent") || "");

  if (intent === "override_set") {
    const variantGid = String(form.get("variantGid") || "");
    const currencyCode = String(form.get("currencyCode") || "");
    const amount = String(form.get("amount") || "");
    const reason = String(form.get("reason") || "").trim();

    const overrideMinor = parseMoneyToMinor(amount);
    if (!variantGid || !currencyCode || overrideMinor === null || !reason) {
      return { ok: false, error: "Missing override amount or reason." };
    }

    await prisma.variantOverride.upsert({
      where: { shop_variantGid_currencyCode: { shop, variantGid, currencyCode } },
      create: { shop, variantGid, currencyCode, overridePriceMinor: overrideMinor, reason },
      update: { overridePriceMinor: overrideMinor, reason },
    });

    await setVariantHighestLegalBefore(admin, variantGid, currencyCode, overrideMinor);
    return { ok: true, message: "Override saved and published to the theme." };
  }

  if (intent === "override_clear") {
    const variantGid = String(form.get("variantGid") || "");
    const currencyCode = String(form.get("currencyCode") || "");

    if (!variantGid || !currencyCode) return { ok: false, error: "Missing variant." };

    await prisma.variantOverride.deleteMany({ where: { shop, variantGid, currencyCode } });

    const activeSession = await prisma.reductionSession.findFirst({
      where: { shop, variantGid, currencyCode, endedAt: null },
      orderBy: [{ startedAt: "desc" }],
    });

    if (activeSession) {
      await setVariantHighestLegalBefore(admin, variantGid, currencyCode, activeSession.referencePriceMinor);
    } else {
      await setVariantHighestLegalBefore(admin, variantGid, currencyCode, null);
    }

    return { ok: true, message: "Override cleared." };
  }

  if (intent === "history_delete") {
    const productGid = String(form.get("productGid") || "");
    const confirm = String(form.get("confirm") || "").trim();
    if (!productGid || confirm !== "DELETE") {
      return { ok: false, error: "Type DELETE to confirm." };
    }

    const variants = await prisma.pricePoint.findMany({
      where: { shop, productGid },
      distinct: ["variantGid", "currencyCode"],
      select: { variantGid: true, currencyCode: true },
      take: 200,
    });

    await prisma.pricePoint.deleteMany({ where: { shop, productGid } });
    await prisma.reductionSession.deleteMany({
      where: {
        shop,
        variantGid: { in: variants.map((v) => v.variantGid) },
      },
    });
    await prisma.variantOverride.deleteMany({
      where: {
        shop,
        variantGid: { in: variants.map((v) => v.variantGid) },
      },
    });

    // Best-effort: delete metafields (limited).
    for (const v of variants.slice(0, 50)) {
      await deleteVariantMetafield(admin, v.variantGid);
    }

    return { ok: true, message: "History deleted for product." };
  }

  return { ok: false, error: "Unknown action." };
};

export const loader = async ({ request }) => {
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim();
  const product = (url.searchParams.get("product") || "").trim();
  const overrideKey = (url.searchParams.get("override") || "").trim();

  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;

  const settings = await prisma.shopSettings.upsert({
    where: { shop },
    create: { shop, lookbackDays: 30, progressiveReductions: true },
    update: {},
  });

  const where = {
    shop,
    ...(product ? { productGid: product } : {}),
    ...(q
      ? {
          OR: [{ variantGid: { contains: q } }, { productGid: { contains: q } }],
        }
      : {}),
  };

  const latestPerVariant = await prisma.pricePoint.findMany({
    where,
    distinct: ["variantGid"],
    orderBy: [{ recordedAt: "desc" }, { createdAt: "desc" }],
    take: product ? 100 : 250,
  });

  const variantGids = latestPerVariant.map((p) => p.variantGid);
  const labels = await fetchVariantLabels(admin, variantGids);

  const activeSessions = await prisma.reductionSession.findMany({
    where: {
      shop,
      endedAt: null,
      ...(variantGids.length ? { variantGid: { in: variantGids } } : {}),
    },
    orderBy: [{ startedAt: "desc" }],
    take: 1000,
  });

  const activeByVariantCurrency = new Map();
  for (const s of activeSessions) {
    const k = `${s.variantGid}::${s.currencyCode}`;
    if (!activeByVariantCurrency.has(k)) activeByVariantCurrency.set(k, s);
  }

  const overrides = await prisma.variantOverride.findMany({
    where: {
      shop,
      ...(variantGids.length ? { variantGid: { in: variantGids } } : {}),
    },
  });
  const overrideByVariantCurrency = new Map();
  for (const o of overrides) {
    overrideByVariantCurrency.set(`${o.variantGid}::${o.currencyCode}`, o);
  }

  if (!product) {
    // Product overview.
    const byProduct = new Map();
    for (const p of latestPerVariant) {
      if (!p.productGid) continue;
      const k = p.productGid;
      const label = labels.get(p.variantGid);
      const productTitle = label?.productTitle ?? "Product";

      const rec = byProduct.get(k) || {
        productGid: k,
        productTitle,
        lastEventAt: p.recordedAt,
        variantsTracked: 0,
        activeReductions: 0,
        overrides: 0,
      };

      rec.lastEventAt = rec.lastEventAt > p.recordedAt ? rec.lastEventAt : p.recordedAt;
      rec.variantsTracked += 1;

      const active = activeByVariantCurrency.get(`${p.variantGid}::${p.currencyCode}`);
      if (active) rec.activeReductions += 1;

      const ov = overrideByVariantCurrency.get(`${p.variantGid}::${p.currencyCode}`);
      if (ov) rec.overrides += 1;

      byProduct.set(k, rec);
    }

    const products = [...byProduct.values()]
      .sort((a, b) => b.lastEventAt.getTime() - a.lastEventAt.getTime())
      .slice(0, 25)
      .map((p) => ({
        ...p,
        lastEventAt: p.lastEventAt.toISOString(),
      }));

    return {
      shop,
      settings: {
        lookbackDays: settings.lookbackDays,
        progressiveReductions: settings.progressiveReductions,
      },
      query: { q },
      view: { product: null },
      products,
    };
  }

  // Product detail.
  const productLabel = labels.get(latestPerVariant[0]?.variantGid);
  const productTitle = productLabel?.productTitle ?? "Product";

  const variants = [];
  for (const p of latestPerVariant) {
    const label = labels.get(p.variantGid);
    const k = `${p.variantGid}::${p.currencyCode}`;
    const active = activeByVariantCurrency.get(k) || null;
    const ov = overrideByVariantCurrency.get(k) || null;

    let expiresAt = null;
    if (active) {
      expiresAt = await computeReferenceFloorExpiresAt({
        prismaClient: prisma,
        shop,
        variantGid: active.variantGid,
        currencyCode: active.currencyCode,
        startedAt: active.startedAt,
        referencePriceMinor: active.referencePriceMinor,
        lookbackDays: active.lookbackDays,
      });
    }

    variants.push({
      variantGid: p.variantGid,
      variantIdShort: gidTail(p.variantGid),
      variantTitle: label?.variantTitle ?? "Variant",
      currencyCode: p.currencyCode,
      lastRecordedAt: p.recordedAt.toISOString(),
      currentPriceMinor: p.priceMinor.toString(),
      legalBeforeMinor: ov
        ? ov.overridePriceMinor.toString()
        : active
          ? active.referencePriceMinor.toString()
          : null,
      status: ov ? "OVERRIDE" : active ? "ACTIVE_REDUCTION" : "TRACKING",
      activeReduction: active
        ? {
            startedAt: active.startedAt.toISOString(),
            lookbackDays: active.lookbackDays,
            referenceMethod: active.referenceMethod,
            expiresAt: expiresAt ? expiresAt.toISOString() : null,
            expiresInDays: expiresAt ? daysBetween(new Date(), expiresAt) : null,
          }
        : null,
      override: ov
        ? {
            reason: ov.reason,
            updatedAt: ov.updatedAt.toISOString(),
          }
        : null,
    });
  }

  const events = await prisma.pricePoint.findMany({
    where: { shop, productGid: product },
    orderBy: [{ recordedAt: "desc" }, { createdAt: "desc" }],
    take: 100,
  });

  const eventRows = events.map((p) => {
    const label = labels.get(p.variantGid);
    return {
      id: p.id,
      recordedAt: p.recordedAt.toISOString(),
      variantIdShort: gidTail(p.variantGid),
      variantTitle: label?.variantTitle ?? "Variant",
      currencyCode: p.currencyCode,
      priceMinor: p.priceMinor.toString(),
      source: p.source,
    };
  });

  return {
    shop,
    settings: {
      lookbackDays: settings.lookbackDays,
      progressiveReductions: settings.progressiveReductions,
    },
    query: { q },
    view: { product, productTitle },
    variants,
    overrideKey,
    events: eventRows,
  };
};

function statusBadge(status) {
  if (status === "OVERRIDE") return <s-badge tone="warning">Override</s-badge>;
  if (status === "ACTIVE_REDUCTION") return <s-badge tone="success">Active reduction</s-badge>;
  return <s-badge tone="info">Tracking</s-badge>;
}

export default function PriceHistoryPage() {
  const data = useLoaderData();
  const actionData = useActionData();

  const { shop, settings, query, view } = data;

  return (
    <s-page heading="Price history" subheading={shop}>
      {actionData?.message && (
        <s-section>
          <s-banner tone={actionData.ok ? "success" : "warning"}>
            {actionData.message || actionData.error}
          </s-banner>
        </s-section>
      )}
      {actionData?.error && !actionData?.message && (
        <s-section>
          <s-banner tone="warning">{actionData.error}</s-banner>
        </s-section>
      )}

      {!view.product ? (
        <>
          <s-section>
            <s-paragraph>
              Product overview. Pick a product to see reduction status, override
              controls, and the last events.
            </s-paragraph>
          </s-section>

          <s-section>
            <Form method="get">
              <s-stack direction="inline" gap="base" style={{ alignItems: "end", flexWrap: "wrap" }}>
                <s-text-field
                  label="Search"
                  name="q"
                  placeholder="Product GID / Variant ID"
                  value={query.q}
                ></s-text-field>
                <s-button type="submit">Search</s-button>
              </s-stack>
            </Form>
            <s-paragraph>
              Lookback: {settings.lookbackDays} days · Progressive reductions:{" "}
              {settings.progressiveReductions ? "on" : "off"}
            </s-paragraph>
          </s-section>

          <s-section heading="Products">
            {data.products.length === 0 ? (
              <s-paragraph>No tracked products yet.</s-paragraph>
            ) : (
              <s-box padding="base" borderWidth="base" borderRadius="base">
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse" }}>
                    <thead>
                      <tr>
                        <th align="left">Product</th>
                        <th align="left">Tracked variants</th>
                        <th align="left">Active reductions</th>
                        <th align="left">Overrides</th>
                        <th align="left">Last event</th>
                        <th align="left"></th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.products.map((p) => (
                        <tr key={p.productGid}>
                          <td style={{ paddingRight: 12, minWidth: 260 }}>
                            <div style={{ fontWeight: 650 }}>{p.productTitle}</div>
                            <div style={{ color: "var(--s-color-text-subdued)" }}>
                              <code>{gidTail(p.productGid)}</code>
                            </div>
                          </td>
                          <td>{p.variantsTracked}</td>
                          <td>{p.activeReductions}</td>
                          <td>{p.overrides}</td>
                          <td style={{ whiteSpace: "nowrap" }}>
                            {new Date(p.lastEventAt).toLocaleString()}
                          </td>
                          <td style={{ whiteSpace: "nowrap" }}>
                            <s-button href={`/app/price-history?product=${encodeURIComponent(p.productGid)}`}>
                              Open
                            </s-button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <s-paragraph>
                  Showing up to 25 products (most recently updated).
                </s-paragraph>
              </s-box>
            )}
          </s-section>
        </>
      ) : (
        <>
          <s-section>
            <s-stack direction="inline" gap="base" style={{ alignItems: "center", flexWrap: "wrap" }}>
              <s-button href="/app/price-history" variant="tertiary">← Back to products</s-button>
              <s-heading>{view.productTitle}</s-heading>
              <s-badge tone="info">{data.variants.length} variants</s-badge>
            </s-stack>
          </s-section>

          <s-section heading="Variants">
            <s-paragraph>
              “Highest legal before” is computed on the first markdown, using the
              lowest price in the previous {settings.lookbackDays} days.
            </s-paragraph>
            <s-box padding="base" borderWidth="base" borderRadius="base">
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
                  <thead>
                    <tr>
                      <th align="left">Variant</th>
                      <th align="left">Current</th>
                      <th align="left">Legal before</th>
                      <th align="left">Status</th>
                      <th align="left">Basis expires</th>
                      <th align="left">Override</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.variants.map((v) => (
                      <tr key={`${v.variantGid}::${v.currencyCode}`}>
                        <td style={{ paddingRight: 12, minWidth: 260 }}>
                          <div style={{ fontWeight: 650 }}>{v.variantTitle}</div>
                          <div style={{ color: "var(--s-color-text-subdued)" }}>
                            <code>{v.variantIdShort}</code>
                          </div>
                        </td>
                        <td style={{ whiteSpace: "nowrap", paddingRight: 12 }}>
                          {v.currencyCode} {formatMinor(v.currentPriceMinor)}
                        </td>
                        <td style={{ whiteSpace: "nowrap", paddingRight: 12 }}>
                          {v.legalBeforeMinor
                            ? `${v.currencyCode} ${formatMinor(v.legalBeforeMinor)}`
                            : "-"}
                          {v.activeReduction?.startedAt && (
                            <div style={{ color: "var(--s-color-text-subdued)" }}>
                              Since {new Date(v.activeReduction.startedAt).toLocaleDateString()}
                            </div>
                          )}
                        </td>
                        <td style={{ paddingRight: 12, maxWidth: 260 }}>
                          {statusBadge(v.status)}
                          <span
                            className="ph-info"
                            title={
                              v.status === "OVERRIDE"
                                ? "Pinned. Clear override to resume automatic updates."
                                : v.status === "ACTIVE_REDUCTION" && settings.progressiveReductions
                                  ? "Further markdowns won't change it. Price increase ends the reduction."
                                  : v.status === "ACTIVE_REDUCTION"
                                    ? "Next markdown may recompute (progressive off)."
                                    : "First markdown sets the reference on price decrease."
                            }
                          >
                            i
                          </span>
                        </td>
                        <td style={{ whiteSpace: "nowrap", paddingRight: 12 }}>
                          {v.activeReduction?.expiresAt
                            ? `${new Date(v.activeReduction.expiresAt).toLocaleDateString()} (${v.activeReduction.expiresInDays}d)`
                            : "-"}
                        </td>
                        <td style={{ minWidth: 220 }}>
                          {v.status === "OVERRIDE" && v.override?.reason ? (
                            <div style={{ color: "var(--s-color-text-subdued)", marginBottom: 6 }}>
                              Reason: {v.override.reason}
                            </div>
                          ) : null}
                          <Form method="get">
                            <input type="hidden" name="product" value={view.product} />
                            <input
                              type="hidden"
                              name="override"
                              value={`${v.variantGid}::${v.currencyCode}`}
                            />
                            <s-button type="submit">Edit</s-button>
                          </Form>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </s-box>
          </s-section>

          {data.overrideKey ? (
            <s-section heading="Manual override">
              {(() => {
                const found = data.variants.find(
                  (v) => `${v.variantGid}::${v.currencyCode}` === data.overrideKey,
                );
                if (!found) return <s-paragraph>Variant not found.</s-paragraph>;

                return (
                  <s-box padding="base" borderWidth="base" borderRadius="base">
                    <s-paragraph>
                      <strong>{found.variantTitle}</strong> · <code>{found.variantIdShort}</code>
                    </s-paragraph>
                    <s-banner tone="warning">
                      Manual override can make storefront pricing non-compliant.
                      Use only if you understand the consequences.
                    </s-banner>
                    <Form method="post">
                      <input type="hidden" name="intent" value="override_set" />
                      <input type="hidden" name="variantGid" value={found.variantGid} />
                      <input type="hidden" name="currencyCode" value={found.currencyCode} />
                      <s-stack direction="block" gap="base">
                        <s-text-field
                          label="Override amount"
                          name="amount"
                          placeholder="e.g. 199.00"
                        ></s-text-field>
                        <s-text-field
                          label="Reason"
                          name="reason"
                          placeholder="Required"
                        ></s-text-field>
                        <s-stack direction="inline" gap="base">
                          <s-button type="submit" variant="primary">
                            Save override
                          </s-button>
                          {found.status === "OVERRIDE" && (
                            <Form method="post">
                              <input type="hidden" name="intent" value="override_clear" />
                              <input type="hidden" name="variantGid" value={found.variantGid} />
                              <input type="hidden" name="currencyCode" value={found.currencyCode} />
                              <s-button type="submit" variant="tertiary">
                                Clear override
                              </s-button>
                            </Form>
                          )}
                          <s-button href={`/app/price-history?product=${encodeURIComponent(view.product)}`} variant="tertiary">
                            Close
                          </s-button>
                        </s-stack>
                      </s-stack>
                    </Form>
                  </s-box>
                );
              })()}
            </s-section>
          ) : null}

          <s-section heading="Recent events">
            <s-box padding="base" borderWidth="base" borderRadius="base">
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse" }}>
                  <thead>
                    <tr>
                      <th align="left">When</th>
                      <th align="left">Variant</th>
                      <th align="left">Price</th>
                      <th align="left">Source</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.events.map((e) => (
                      <tr key={e.id}>
                        <td style={{ whiteSpace: "nowrap", paddingRight: 12 }}>
                          {new Date(e.recordedAt).toLocaleString()}
                        </td>
                        <td style={{ paddingRight: 12 }}>
                          {e.variantTitle} · <code>{e.variantIdShort}</code>
                        </td>
                        <td style={{ whiteSpace: "nowrap", paddingRight: 12 }}>
                          {e.currencyCode} {formatMinor(e.priceMinor)}
                        </td>
                        <td>{e.source}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </s-box>
          </s-section>

          <s-section heading="Danger zone">
            <s-banner tone="warning">
              Deleting history removes your audit trail and will clear the theme
              metafield for variants (best-effort). This can’t be undone.
            </s-banner>
            <Form method="post">
              <input type="hidden" name="intent" value="history_delete" />
              <input type="hidden" name="productGid" value={view.product} />
              <s-stack direction="block" gap="base">
                <s-text-field
                  label='Type "DELETE" to confirm'
                  name="confirm"
                ></s-text-field>
                <s-button type="submit" variant="primary">
                  Delete history for this product
                </s-button>
              </s-stack>
            </Form>
          </s-section>
        </>
      )}
    </s-page>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
