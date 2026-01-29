import { authenticate } from "../shopify.server";

export const loader = async ({ request }) => {
  // Keep route for old links, but redirect to Settings.
  await authenticate.admin(request);
  return new Response(null, {
    status: 302,
    headers: { Location: "/app/settings" },
  });
};
