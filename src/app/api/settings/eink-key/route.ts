/**
 * e-ink dashboard token management.
 *
 * POST   /api/settings/eink-key — Generate a new token
 * DELETE /api/settings/eink-key — Revoke it
 *
 * The token authenticates the e-ink panel's image request
 * (GET /api/eink/dashboard.png?token=…).
 */

import { createApiKeyRoute } from "@/lib/api-key-route";

const { POST, DELETE } = createApiKeyRoute({
  column: "einkApiKey",
  prefix: "ei_",
  label: "e-ink",
});

export { DELETE, POST };
