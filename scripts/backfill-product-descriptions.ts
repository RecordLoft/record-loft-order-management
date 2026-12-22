/**
 * One-time re-sync of existing products. Dry run unless --write is passed.
 * See docs/backfill-descriptions.md.
 */
import { parseArgs } from "node:util";
import { closeDb } from "../app/db.server";
import { unauthenticated } from "../app/shopify.server";
import type { GraphqlRequest } from "../webhooks/product-description.server";
import { runProductBackfill, withRateLimit } from "./product-backfill.server";

const USAGE =
  "Usage: yarn backfill:descriptions --shop <name>.myshopify.com [--product <id>] [--limit <n>] [--all-statuses] [--allow-url-changes] [--write]";

/** Offline tokens expire, so load the session again during long runs. */
const SESSION_REFRESH_MS = 5 * 60_000;

function graphqlForShop(shop: string): GraphqlRequest {
  let current: { graphql: GraphqlRequest; loadedAt: number } | null = null;
  return async (query, options) => {
    if (!current || Date.now() - current.loadedAt > SESSION_REFRESH_MS) {
      const { admin } = await unauthenticated.admin(shop);
      current = { graphql: admin.graphql.bind(admin), loadedAt: Date.now() };
    }
    return current.graphql(query, options);
  };
}

function usageError(message: string): never {
  throw new Error(`${message}\n${USAGE}`);
}

function readOptions() {
  const { values } = parseArgs({
    options: {
      shop: { type: "string" },
      product: { type: "string" },
      limit: { type: "string" },
      "all-statuses": { type: "boolean", default: false },
      "allow-url-changes": { type: "boolean", default: false },
      write: { type: "boolean", default: false },
    },
  });
  if (!values.shop?.endsWith(".myshopify.com")) {
    usageError("--shop must be the store's .myshopify.com domain.");
  }
  const productId = values.product?.replace("gid://shopify/Product/", "");
  if (productId !== undefined && !/^\d+$/.test(productId)) {
    usageError("--product must be a numeric product ID.");
  }
  if (values.limit !== undefined && !/^[1-9]\d*$/.test(values.limit)) {
    usageError("--limit must be a whole number above 0.");
  }
  return {
    shop: values.shop,
    productGid: productId ? `gid://shopify/Product/${productId}` : undefined,
    limit: values.limit ? Number(values.limit) : undefined,
    allStatuses: values["all-statuses"],
    allowUrlChanges: values["allow-url-changes"],
    write: values.write,
  };
}

async function main(): Promise<void> {
  const { shop, ...options } = readOptions();
  console.log(
    options.write
      ? `Updating products on ${shop}`
      : `Dry run on ${shop}: nothing will be written`,
  );

  const summary = await runProductBackfill(
    withRateLimit(graphqlForShop(shop)),
    { ...options, report: (line) => console.log(line) },
  );

  console.log(
    [
      "",
      `Checked: ${summary.checked}`,
      `${options.write ? "Updated" : "Would update"}: ${summary.changed}`,
      `Already current: ${summary.current}`,
      `Held, URL would change: ${summary.heldForUrl.length}`,
      `Failed: ${summary.failed.length}`,
      ...summary.failed.map((line) => `  ${line}`),
    ].join("\n"),
  );
  if (summary.stopped) console.error(`\nSTOPPED EARLY: ${summary.stopped}`);
  if (summary.stopped || summary.failed.length > 0) process.exitCode = 1;
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(closeDb);
