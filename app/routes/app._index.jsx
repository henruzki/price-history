import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { useLoaderData } from "react-router";

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;

  const [settings, pricePointsCount, activeSessionsCount, latestPoint] =
    await Promise.all([
      prisma.shopSettings.upsert({
        where: { shop },
        create: { shop, lookbackDays: 30, progressiveReductions: true },
        update: {},
      }),
      prisma.pricePoint.count({ where: { shop } }),
      prisma.reductionSession.count({ where: { shop, endedAt: null } }),
      prisma.pricePoint.findFirst({
        where: { shop },
        orderBy: [{ recordedAt: "desc" }, { createdAt: "desc" }],
        select: { recordedAt: true, variantGid: true },
      }),
    ]);

  const recentVariants = await prisma.pricePoint.findMany({
    where: { shop },
    orderBy: [{ recordedAt: "desc" }, { createdAt: "desc" }],
    take: 500,
    select: { variantGid: true },
  });
  const variantsTracked = new Set(recentVariants.map((p) => p.variantGid)).size;

  return {
    shop,
    metrics: {
      pricePoints: pricePointsCount,
      variantsTracked,
      activeReductions: activeSessionsCount,
      lastEventAt: latestPoint?.recordedAt?.toISOString() ?? null,
      lastEventVariant: latestPoint?.variantGid ?? null,
    },
    settings: {
      lookbackDays: settings.lookbackDays,
      progressiveReductions: settings.progressiveReductions,
    },
  };
};

export default function Index() {
  const { shop, metrics, settings } = useLoaderData();

  return (
    <s-page heading="Price History" subheading={shop}>
      <s-section>
        <div className="ph-hero">
          <s-box padding="base">
            <div className="ph-hero-inner">
              <img className="ph-logo" src="/price-history-mark.svg" alt="" />
              <div>
                <h2 className="ph-hero-title">Reference prices you can trust</h2>
                <p className="ph-hero-sub">
                  Tracks variant price changes and computes the EU + Norway-style
                  “highest legal before” price for theme display.
                </p>
              </div>
            </div>
          </s-box>
        </div>
      </s-section>

      <s-section>
        <div className="ph-kpi">
          <s-badge tone="info">{metrics.pricePoints} events stored</s-badge>
          <s-badge tone="info">{metrics.variantsTracked} variants tracked</s-badge>
          <s-badge tone="info">{metrics.activeReductions} active reductions</s-badge>
        </div>
      </s-section>

      <s-section heading="Status">
        <s-paragraph>
          {metrics.lastEventAt
            ? `Last price event: ${new Date(metrics.lastEventAt).toLocaleString()}`
            : "No price events yet. Once you change a variant price, the app will start tracking."}
        </s-paragraph>
        {metrics.lastEventVariant && (
          <s-paragraph>
            Last variant tracked: <code>{metrics.lastEventVariant}</code>
          </s-paragraph>
        )}
      </s-section>

      <s-section heading="Getting started">
        <s-unordered-list>
          <s-list-item>
            Set your lookback window (default {settings.lookbackDays} days) in{" "}
            <s-link href="/app/settings">Settings</s-link>.
          </s-list-item>
          <s-list-item>
            Change a variant price in Shopify Admin to generate a tracking event.
          </s-list-item>
          <s-list-item>
            Open <s-link href="/app/price-history">Price history</s-link> to
            verify events and reductions.
          </s-list-item>
          <s-list-item>
            Install the theme price block from <s-link href="/app/help">Help</s-link>
            to display “highest legal before” in your theme.
          </s-list-item>
        </s-unordered-list>
      </s-section>

      <s-section heading="Trust & transparency">
        <s-paragraph>
          The app stores an audit trail of price changes in its database and
          writes the current computed “highest legal before” to variant
          metafields for display. You can always inspect both.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
