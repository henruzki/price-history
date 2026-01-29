import prisma from "../db.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { Form, useActionData, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import { runInitialBackfill } from "../services/backfill.server";

const DEFAULT_SETTINGS = {
  lookbackDays: 30,
  progressiveReductions: true,
  countryCode: null,
};

async function getOrCreateSettings(shop) {
  return prisma.shopSettings.upsert({
    where: { shop },
    create: {
      shop,
      lookbackDays: DEFAULT_SETTINGS.lookbackDays,
      progressiveReductions: DEFAULT_SETTINGS.progressiveReductions,
      countryCode: DEFAULT_SETTINGS.countryCode,
    },
    update: {},
  });
}

export const loader = async ({ request }) => {
  const { session, admin } = await authenticate.admin(request);
  const settings = await getOrCreateSettings(session.shop);
  const shop = session.shop;

  const backfill = await prisma.initialBackfill.upsert({
    where: { shop },
    create: { shop },
    update: {},
  });

  // eslint-disable-next-line no-undef
  const apiKey = process.env.SHOPIFY_API_KEY || "";

  const res = await admin.graphql(
    `#graphql
      query PriceHistoryWebhookSubscriptions {
        webhookSubscriptions(first: 100) {
          edges {
            node {
              id
              topic
              endpoint {
                __typename
                ... on WebhookHttpEndpoint {
                  callbackUrl
                }
              }
            }
          }
        }
      }`,
  );
  const json = await res.json();
  const nodes = json?.data?.webhookSubscriptions?.edges?.map((e) => e.node) ?? [];
  const http = nodes
    .filter((n) => n?.endpoint?.__typename === "WebhookHttpEndpoint")
    .map((n) => ({
      id: n.id,
      topic: n.topic,
      callbackUrl: n.endpoint.callbackUrl,
    }));

  const productsUpdate = http.find(
    (n) => n.topic === "PRODUCTS_UPDATE" && n.callbackUrl?.endsWith("/webhooks/products/update"),
  );

  return {
    shop,
    settings: {
      lookbackDays: settings.lookbackDays,
      progressiveReductions: settings.progressiveReductions,
      countryCode: settings.countryCode,
    },
    integrations: {
      productsUpdateInstalled: Boolean(productsUpdate),
      productsUpdateCallbackUrl: productsUpdate?.callbackUrl ?? null,
      addBlockUrl: `https://${shop}/admin/themes/current/editor?template=product&addAppBlockId=${apiKey}/legal-before-price&target=mainSection`,
    },
    backfill: {
      processedCount: backfill.processedCount,
      completedAt: backfill.completedAt?.toISOString() ?? null,
      lastError: backfill.lastError,
    },
  };
};

export const action = async ({ request }) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = session.shop;

  const form = await request.formData();
  const intent = String(form.get("intent") || "save");

  if (intent === "backfill") {
    const result = await runInitialBackfill({ shop, admin, maxVariants: 500 });
    return {
      ok: true,
      message: result.completed
        ? `Initial scan completed (+${result.processed} variants).`
        : `Initial scan running (+${result.processed} variants). Run again to continue.`,
    };
  }
  const lookbackDaysRaw = form.get("lookbackDays");
  const progressiveRaw = form.get("progressiveReductions");
  const countryCodeRaw = form.get("countryCode");

  const lookbackDays = Math.max(1, Math.min(365, Number(lookbackDaysRaw || 30)));
  const progressiveReductions = progressiveRaw === "on";
  const countryCode = countryCodeRaw ? String(countryCodeRaw).trim().toUpperCase() : null;

  const updated = await prisma.shopSettings.upsert({
    where: { shop },
    create: { shop, lookbackDays, progressiveReductions, countryCode },
    update: { lookbackDays, progressiveReductions, countryCode },
  });

  return {
    ok: true,
    message: "Settings saved",
    settings: {
      lookbackDays: updated.lookbackDays,
      progressiveReductions: updated.progressiveReductions,
      countryCode: updated.countryCode,
    },
  };
};

export default function SettingsPage() {
  const { shop, settings, integrations, backfill } = useLoaderData();
  const actionData = useActionData();

  return (
    <s-page heading="Settings" subheading={shop}>
      {actionData?.message && (
        <s-section>
          <s-banner tone="success">{actionData.message}</s-banner>
        </s-section>
      )}

      <s-section heading="Compliance rules (EU + Norway)">
        <s-paragraph>
          This app tracks variant price changes and computes a “reference price”
          for price reduction displays. v1 uses “lowest price in the last N
          days” (default 30). Progressive reductions can reuse the same
          reference price across successive markdowns.
        </s-paragraph>
        <s-paragraph>
          This is compliance tooling, not legal advice. Always validate against
          your specific markets and pricing practices.
        </s-paragraph>
      </s-section>

      <s-section heading="Rule controls">
        <Form method="post">
          <s-stack direction="block" gap="base">
            <s-text-field
              label="Lookback window (days)"
              name="lookbackDays"
              type="number"
              min="1"
              max="365"
              value={String(settings.lookbackDays)}
            ></s-text-field>

            <s-checkbox
              name="progressiveReductions"
              label="Progressive reductions (keep reference price across successive markdowns)"
              checked={settings.progressiveReductions}
            ></s-checkbox>

            <s-text-field
              label="Country code (optional)"
              name="countryCode"
              placeholder="e.g. NO"
              value={settings.countryCode ?? ""}
            ></s-text-field>

            <s-button type="submit" variant="primary">
              Save
            </s-button>
          </s-stack>
        </Form>
      </s-section>

      <s-section heading="Theme usage">
        <s-paragraph>
          Add the theme block to display the computed “highest legal before”
          price on product pages.
        </s-paragraph>
        <s-button variant="primary" href={integrations.addBlockUrl} target="_blank">
          Add “Legal before price” block to theme
        </s-button>
        <s-paragraph>
          After adding it, remove the theme’s built-in “Price” block.
        </s-paragraph>
        {integrations.productsUpdateInstalled ? (
          <s-paragraph>
            Webhook status: <strong>connected</strong>
            {integrations.productsUpdateCallbackUrl ? (
              <span>
                {" "}
                (<code>{integrations.productsUpdateCallbackUrl}</code>)
              </span>
            ) : null}
          </s-paragraph>
        ) : (
          <s-banner tone="warning">
            Webhook status: products/update not installed yet. Reopen the app in
            Admin (or reinstall/reset dev preview) to trigger registration.
          </s-banner>
        )}
      </s-section>

      <s-section heading="Initial scan">
        <s-paragraph>
          To compute the first “highest legal before” price, the app needs a
          starting price history. On install, it records current variant prices
          and continues in small batches.
        </s-paragraph>

        {backfill.completedAt ? (
          <s-banner tone="success">
            Initial scan completed. Recorded {backfill.processedCount} variants.
          </s-banner>
        ) : (
          <s-banner tone="info">
            Initial scan in progress. Recorded {backfill.processedCount} variants.
            {backfill.lastError ? (
              <s-paragraph>
                Last error: <code>{backfill.lastError}</code>
              </s-paragraph>
            ) : null}
          </s-banner>
        )}

        <Form method="post">
          <input type="hidden" name="intent" value="backfill" />
          <s-button type="submit">Run scan now</s-button>
        </Form>
      </s-section>
    </s-page>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
