import { boundary } from "@shopify/shopify-app-react-router/server";
import { useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  return { shop: session.shop };
};

export default function HelpPage() {
  const { shop } = useLoaderData();

  return (
    <s-page heading="Help" subheading={shop}>
      <s-section heading="What this app does">
        <s-paragraph>
          Price History tracks price changes per variant and computes a
          compliance-oriented reference price for EU + Norway-style price
          reduction displays.
        </s-paragraph>
      </s-section>

      <s-section heading="Where data is stored">
        <s-unordered-list>
          <s-list-item>
            <strong>App database</strong>: full price-point history and reduction
            sessions (audit trail).
          </s-list-item>
          <s-list-item>
            <strong>Variant metafields</strong>: current computed values for
            display in themes.
          </s-list-item>
        </s-unordered-list>
      </s-section>

      <s-section heading="Theme display (metafields)">
        <s-paragraph>
          Recommended: add the theme app block to your product template.
          It renders a price row using the <code>price_history.highest_legal_before</code>{" "}
          metafield.
        </s-paragraph>
        <s-paragraph>
          In the theme editor, add the “Legal before price” block and remove the
          theme’s built-in “Price” block.
        </s-paragraph>
        <s-paragraph>
          You can also render it manually:
        </s-paragraph>
        <s-box padding="base" borderWidth="base" borderRadius="base" background="subdued">
          <pre style={{ margin: 0 }}>
            <code>{`{% assign v = product.selected_or_first_available_variant %}
{% if v.metafields.price_history.highest_legal_before %}
  Was: {{ v.metafields.price_history.highest_legal_before | money }}
{% endif %}`}</code>
          </pre>
        </s-box>
        <s-paragraph>
          Metafield key: <code>highest_legal_before</code>.
        </s-paragraph>
      </s-section>

      <s-section heading="Limitations to know">
        <s-unordered-list>
          <s-list-item>
            Variant price changes are tracked. Discount codes/automatic
            discounts that change checkout totals without changing variant
            prices are not captured in v1.
          </s-list-item>
          <s-list-item>
            Multi-market / multi-currency reference prices need market-aware
            tracking. v1 uses the shop currency.
          </s-list-item>
          <s-list-item>
            This app provides tooling, not legal advice.
          </s-list-item>
        </s-unordered-list>
      </s-section>
    </s-page>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
