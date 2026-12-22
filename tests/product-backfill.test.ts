import { describe, expect, it, vi } from "vitest";
import {
  runProductBackfill,
  withRateLimit,
} from "../scripts/product-backfill.server";
import type { GraphqlRequest } from "../webhooks/product-description.server";

type FakeProduct = {
  title: string;
  handle: string;
  descriptionHtml: string;
  /** Defaults to active. */
  status?: string;
};

const gid = (n: number) => `gid://shopify/Product/${n}`;
const LEGACY =
  '<p>Hi</p><div style="display: none !important;"><strong>DETAILS:</strong><br />\u2022 Artist: Miles</div>';
const CURRENT =
  '<p>Hi</p><div id="record-loft-details"><strong>DETAILS:</strong><br />\u2022 Artist: Miles</div>';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body));
}

/** In-memory shop. `store` changes what Shopify saves; `pageSize` pages the list. */
function fakeShop(
  products: Record<string, FakeProduct>,
  opts: {
    store?: (html: string) => string;
    failRead?: boolean;
    pageSize?: number;
  } = {},
) {
  const writes: string[] = [];
  const graphql = vi.fn<GraphqlRequest>(async (query, options) => {
    const variables = options?.variables ?? {};
    if (query.includes("BackfillProducts")) {
      const ids = Object.keys(products).filter(
        (id) =>
          variables.filter !== "status:active" ||
          (products[id].status ?? "active") === "active",
      );
      const size = opts.pageSize ?? 100;
      const start = Number(variables.cursor ?? 0);
      const end = start + size;
      return json({
        data: {
          products: {
            nodes: ids.slice(start, end).map((id) => ({ id })),
            pageInfo: { hasNextPage: end < ids.length, endCursor: String(end) },
          },
        },
      });
    }
    if (query.includes("productUpdate")) {
      const input = variables.input as {
        id: string;
        descriptionHtml?: string;
        handle?: string;
      };
      writes.push(input.id);
      const product = products[input.id];
      if (input.descriptionHtml !== undefined) {
        const store = opts.store ?? ((html: string) => html);
        product.descriptionHtml = store(input.descriptionHtml);
      }
      if (input.handle) product.handle = input.handle;
      return json({ data: { productUpdate: { userErrors: [] } } });
    }
    if (query.includes("ProductIdByHandle")) {
      return json({ data: { productByIdentifier: null } });
    }
    if (query.includes("UrlRedirectsByQuery")) {
      return json({
        data: {
          urlRedirects: {
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      });
    }
    if (opts.failRead) return json({ errors: [{ message: "boom" }] });
    const id = String(variables.id);
    return json({
      data: {
        product: {
          id,
          ...products[id],
          metafields: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ namespace: "vinyl", key: "artist", value: "Miles" }],
          },
        },
      },
    });
  });
  return { graphql, writes, products };
}

function record(overrides: Partial<FakeProduct> = {}): FakeProduct {
  return {
    title: "Kind of Blue",
    handle: "kind-of-blue",
    descriptionHtml: LEGACY,
    ...overrides,
  };
}

describe("runProductBackfill", () => {
  it("writes nothing on a dry run", async () => {
    const shop = fakeShop({
      [gid(1)]: record(),
      [gid(2)]: record({ descriptionHtml: CURRENT }),
    });
    const summary = await runProductBackfill(shop.graphql, { write: false });
    expect(summary).toMatchObject({ checked: 2, changed: 1, current: 1 });
    expect(shop.writes).toEqual([]);
  });

  it("updates every page once and finds nothing to do on a rerun", async () => {
    const shop = fakeShop(
      { [gid(1)]: record(), [gid(2)]: record(), [gid(3)]: record() },
      { pageSize: 2 },
    );
    const first = await runProductBackfill(shop.graphql, { write: true });
    expect(first).toMatchObject({ changed: 3, failed: [], stopped: null });
    expect(shop.products[gid(1)].descriptionHtml).toBe(CURRENT);

    const second = await runProductBackfill(shop.graphql, { write: true });
    expect(second).toMatchObject({ changed: 0, current: 3 });
    expect(shop.writes).toEqual([gid(1), gid(2), gid(3)]);
  });

  it("accepts Shopify reformatting the saved HTML", async () => {
    const shop = fakeShop(
      { [gid(1)]: record(), [gid(2)]: record() },
      {
        store: (html) =>
          html.replaceAll("<br />", "<br>").replace("<strong>", "\n<strong>"),
      },
    );
    const summary = await runProductBackfill(shop.graphql, { write: true });
    expect(summary).toMatchObject({ changed: 2, stopped: null });
  });

  it("stops after the first product Shopify stores differently", async () => {
    const shop = fakeShop(
      { [gid(1)]: record(), [gid(2)]: record() },
      { store: (html) => html.replace(' id="record-loft-details"', "") },
    );
    const summary = await runProductBackfill(shop.graphql, { write: true });
    expect(summary.stopped).toContain("out of date after saving");
    expect(shop.writes).toEqual([gid(1)]);
  });

  it("holds products whose URL would change unless allowed", async () => {
    const shop = fakeShop({ [gid(1)]: record({ handle: "old" }) });
    const held = await runProductBackfill(shop.graphql, { write: true });
    expect(held.heldForUrl).toHaveLength(1);
    expect(shop.writes).toEqual([]);

    const allowed = await runProductBackfill(shop.graphql, {
      write: true,
      allowUrlChanges: true,
    });
    expect(allowed).toMatchObject({ changed: 1, stopped: null });
    expect(shop.products[gid(1)].handle).toBe("kind-of-blue");
  });

  it("covers only active products unless told to include every status", async () => {
    const shop = fakeShop({
      [gid(1)]: record(),
      [gid(2)]: record({ status: "archived" }),
      [gid(3)]: record({ status: "draft" }),
    });
    await runProductBackfill(shop.graphql, { write: true });
    expect(shop.writes).toEqual([gid(1)]);
    await runProductBackfill(shop.graphql, { write: true, allStatuses: true });
    expect(shop.writes).toEqual([gid(1), gid(2), gid(3)]);
  });

  it("honors a single product and a limit", async () => {
    const shop = fakeShop({
      [gid(1)]: record(),
      [gid(2)]: record(),
      [gid(3)]: record(),
    });
    await runProductBackfill(shop.graphql, { write: true, productGid: gid(2) });
    expect(shop.writes).toEqual([gid(2)]);
    await runProductBackfill(shop.graphql, { write: true, limit: 1 });
    expect(shop.writes).toEqual([gid(2), gid(1)]);
  });

  it("gives up after five failures in a row", async () => {
    const products = Object.fromEntries(
      Array.from({ length: 8 }, (_, n) => [gid(n + 1), record()]),
    );
    const shop = fakeShop(products, { failRead: true });
    const summary = await runProductBackfill(shop.graphql, { write: true });
    expect(summary.failed).toHaveLength(5);
    expect(summary.stopped).toContain("in a row failed");
  });
});

describe("withRateLimit", () => {
  it("retries throttled responses and thrown throttle errors", async () => {
    const sleep = vi.fn(async () => undefined);
    const inner = vi
      .fn<GraphqlRequest>()
      .mockResolvedValueOnce(json({ errors: [{ message: "Throttled" }] }))
      .mockRejectedValueOnce(new Error("Throttled"))
      .mockResolvedValueOnce(json({ data: { ok: true } }));
    const response = await withRateLimit(inner, sleep)("query");
    await expect(response.json()).resolves.toEqual({ data: { ok: true } });
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("does not retry other errors", async () => {
    const sleep = vi.fn(async () => undefined);
    const inner = vi.fn<GraphqlRequest>().mockRejectedValue(new Error("nope"));
    await expect(withRateLimit(inner, sleep)("query")).rejects.toThrow("nope");
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("waits until half of the rate limit is available", async () => {
    const sleep = vi.fn(async () => undefined);
    const inner = vi.fn<GraphqlRequest>().mockResolvedValue(
      json({
        data: {},
        extensions: {
          cost: {
            throttleStatus: {
              maximumAvailable: 2000,
              currentlyAvailable: 800,
              restoreRate: 100,
            },
          },
        },
      }),
    );
    await withRateLimit(inner, sleep)("query");
    expect(sleep).toHaveBeenCalledWith(2000);
  });
});
