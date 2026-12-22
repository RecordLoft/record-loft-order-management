import {
  planProductSync,
  syncProductDescription,
  type GraphqlRequest,
} from "../webhooks/product-description.server";

export const BACKFILL_PRODUCTS_QUERY = `#graphql
  query BackfillProducts($cursor: String, $filter: String) {
    products(first: 100, after: $cursor, query: $filter, sortKey: ID) {
      nodes {
        id
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

/** Stop when this many products in a row fail: something bigger is wrong. */
const MAX_CONSECUTIVE_FAILURES = 5;
const MAX_THROTTLE_RETRIES = 8;

export type BackfillOptions = {
  /** False only reports what would change. */
  write: boolean;
  /** One product instead of the whole list. */
  productGid?: string;
  /** Include draft, archived and unlisted products, not only active ones. */
  allStatuses?: boolean;
  /** Stop after this many products changed (or would change). */
  limit?: number;
  /** Without this, products whose URL would change are listed and left alone. */
  allowUrlChanges?: boolean;
  report?: (line: string) => void;
};

export type BackfillSummary = {
  checked: number;
  /** Updated, or would be updated on a dry run. */
  changed: number;
  current: number;
  heldForUrl: string[];
  failed: string[];
  /** Set when the run stopped early because something was wrong. */
  stopped: string | null;
};

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

function isThrottled(value: unknown): boolean {
  if (value instanceof Response) return value.status === 429;
  const text = value instanceof Error ? value.message : JSON.stringify(value);
  return /throttled|too many requests/i.test(text ?? "");
}

/**
 * Retry throttled requests, and pause while under half of Shopify's rate limit
 * is left. The worker shares that limit, so live webhooks need the headroom.
 */
export function withRateLimit(
  graphql: GraphqlRequest,
  sleep: Sleep = realSleep,
): GraphqlRequest {
  return async (query, options) => {
    for (let attempt = 0; ; attempt += 1) {
      const canRetry = attempt < MAX_THROTTLE_RETRIES;
      const backoffMs = Math.min(30_000, 1000 * 2 ** attempt);

      let text: string;
      try {
        text = await (await graphql(query, options)).text();
      } catch (error) {
        if (!canRetry || !isThrottled(error)) throw error;
        await sleep(backoffMs);
        continue;
      }

      const json = JSON.parse(text) as {
        errors?: unknown;
        extensions?: {
          cost?: {
            throttleStatus?: {
              maximumAvailable: number;
              currentlyAvailable: number;
              restoreRate: number;
            };
          };
        };
      };
      if (json.errors && canRetry && isThrottled(json.errors)) {
        await sleep(backoffMs);
        continue;
      }

      const status = json.extensions?.cost?.throttleStatus;
      if (status && status.restoreRate > 0) {
        const missing = status.maximumAvailable / 2 - status.currentlyAvailable;
        if (missing > 0) await sleep((missing / status.restoreRate) * 1000);
      }
      return new Response(text);
    }
  };
}

async function* listProductIds(
  graphql: GraphqlRequest,
  allStatuses: boolean,
): AsyncGenerator<string> {
  let cursor: string | null = null;
  do {
    const response = await graphql(BACKFILL_PRODUCTS_QUERY, {
      variables: { cursor, filter: allStatuses ? null : "status:active" },
    });
    const json = (await response.json()) as {
      data?: {
        products?: {
          nodes: { id: string }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
      errors?: unknown;
    };
    const products = json.data?.products;
    if (json.errors || !products) {
      throw new Error(
        `Could not list products: ${JSON.stringify(json.errors ?? json)}`,
      );
    }
    for (const node of products.nodes) yield node.id;
    cursor = products.pageInfo.hasNextPage ? products.pageInfo.endCursor : null;
  } while (cursor);
}

async function describeError(error: unknown): Promise<string> {
  if (error instanceof Response) {
    return `HTTP ${error.status} ${(await error.text().catch(() => "")).slice(0, 300)}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Run the normal product sync over existing products, one at a time.
 *
 * Every write makes Shopify send a products/update webhook. The worker skips it
 * only if Shopify stored exactly what we sent, otherwise the two would rewrite
 * the product forever. So each product is read back after its write, and the
 * run stops at the first one that still looks out of date.
 */
export async function runProductBackfill(
  graphql: GraphqlRequest,
  options: BackfillOptions,
): Promise<BackfillSummary> {
  const report = options.report ?? (() => undefined);
  const summary: BackfillSummary = {
    checked: 0,
    changed: 0,
    current: 0,
    heldForUrl: [],
    failed: [],
    stopped: null,
  };
  let consecutiveFailures = 0;

  /** Returns an error message, or null when the product was handled. */
  async function handleProduct(id: string): Promise<string | null> {
    const plan = await planProductSync(graphql, id);
    if (!plan.ok) return plan.message;

    if (plan.nextDescription === null && plan.nextHandle === null) {
      summary.current += 1;
      return null;
    }

    const label = `${id} "${plan.product.title}"`;
    if (plan.nextHandle !== null && !options.allowUrlChanges) {
      const change = `${plan.product.handle} -> ${plan.nextHandle}`;
      summary.heldForUrl.push(`${label}: ${change}`);
      report(`HELD (URL would change) ${label}: ${change}`);
      return null;
    }

    const parts = [
      plan.nextDescription !== null ? "description" : null,
      plan.nextHandle !== null
        ? `URL ${plan.product.handle} -> ${plan.nextHandle}`
        : null,
    ]
      .filter(Boolean)
      .join(", ");

    if (!options.write) {
      summary.changed += 1;
      report(`WOULD UPDATE ${label}: ${parts}`);
      return null;
    }

    const result = await syncProductDescription(graphql, id);
    if (result.outcome === "error") return result.message;
    summary.changed += 1;

    const after = await planProductSync(graphql, id);
    if (!after.ok) return `saved, but could not read it back: ${after.message}`;
    if (after.nextDescription !== null || after.nextHandle !== null) {
      summary.stopped = `${label} still looks out of date after saving. Shopify may have changed the HTML, or someone edited the product at the same time. Check it before continuing: the worker could keep rewriting it.`;
      return null;
    }
    report(`UPDATED ${label}: ${parts}`);
    return null;
  }

  const ids: AsyncIterable<string> | string[] = options.productGid
    ? [options.productGid]
    : listProductIds(graphql, options.allStatuses ?? false);

  for await (const id of ids) {
    summary.checked += 1;
    let failure: string | null;
    try {
      failure = await handleProduct(id);
    } catch (error) {
      failure = await describeError(error);
    }

    if (failure !== null) {
      summary.failed.push(`${id}: ${failure}`);
      report(`FAILED ${id}: ${failure}`);
      consecutiveFailures += 1;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        summary.stopped = `${consecutiveFailures} products in a row failed.`;
      }
    } else {
      consecutiveFailures = 0;
    }

    if (summary.stopped) break;
    if (options.limit !== undefined && summary.changed >= options.limit) break;
  }

  return summary;
}
