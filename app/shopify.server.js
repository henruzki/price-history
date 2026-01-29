import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  DeliveryMethod,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";
import { runInitialBackfill } from "./services/backfill.server";

let shopify;

async function ensureMetafieldDefinitions(admin) {
  const defs = [
    {
      name: "Highest legal before price",
      namespace: "price_history",
      key: "highest_legal_before",
      type: "money",
      ownerType: "PRODUCTVARIANT",
      description:
        "Computed reference price for price reduction displays (EU + Norway preset).",
      access: { storefront: "PUBLIC_READ" },
    },
  ];

  for (const definition of defs) {
    const res = await admin.graphql(
      `#graphql
        mutation PriceHistoryMetafieldDefinitionCreate($definition: MetafieldDefinitionInput!) {
          metafieldDefinitionCreate(definition: $definition) {
            createdDefinition {
              id
              namespace
              key
            }
            userErrors {
              field
              message
              code
            }
          }
        }`,
      { variables: { definition } },
    );
    const json = await res.json();
    const errs = json?.data?.metafieldDefinitionCreate?.userErrors ?? [];
    if (errs.length) {
      // Ignore "already exists" errors.
      const nonTaken = errs.filter((e) => e.code !== "TAKEN");
      if (nonTaken.length) {
        console.error("MetafieldDefinitionCreate userErrors", nonTaken);
      }
    }
  }
}

shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.October25,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  // Ensure critical webhooks are registered for each shop after install.
  // This makes webhook delivery resilient to config resets during development.
  webhooks: {
    APP_UNINSTALLED: {
      deliveryMethod: DeliveryMethod.Http,
      callbackUrl: "/webhooks/app/uninstalled",
    },
    APP_SCOPES_UPDATE: {
      deliveryMethod: DeliveryMethod.Http,
      callbackUrl: "/webhooks/app/scopes_update",
    },
    PRODUCTS_UPDATE: {
      deliveryMethod: DeliveryMethod.Http,
      callbackUrl: "/webhooks/products/update",
    },
  },
  hooks: {
    afterAuth: async ({ session, admin }) => {
      // Create metafield definitions so merchants can view/use the values.
      // Safe to call repeatedly.
      await ensureMetafieldDefinitions(admin);

      // Register webhooks for the shop.
      await shopify.registerWebhooks({ session });

      // Seed initial variant prices so the first markdown has history.
      // Incremental and safe to call repeatedly.
      try {
        await runInitialBackfill({ shop: session.shop, admin, maxVariants: 250 });
      } catch (err) {
        console.error("Initial backfill failed", err);
      }
    },
  },
  future: {
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.October25;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
