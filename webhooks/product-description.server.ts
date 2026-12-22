import { log } from "./log.server";

/**
 * Opens the record details block. The block is visible wherever the description
 * is shown (Shop app, Shopify Collective partner stores). Our own theme looks
 * for this id in sections/product.liquid and leaves the block out, so change
 * both together.
 */
const DETAILS_MARKER = '<div id="record-loft-details">';

/** Block opener written before the id existed; still replaced on sync. */
const LEGACY_HIDDEN_MARKER = '<div style="display: none !important;">';

/** Metafields to include in the record details block (order preserved). */
export const DESCRIPTION_METAFIELDS = [
  { namespace: "vinyl", key: "artist", label: "Artist" },
  { namespace: "shopify", key: "music-genre", label: "Genre" },
  { namespace: "vinyl", key: "format", label: "Format" },
  { namespace: "vinyl", key: "speed", label: "Speed", suffix: " RPM" },
  { namespace: "vinyl", key: "vinyl_grade", label: "Vinyl Grade" },
  {
    namespace: "vinyl",
    key: "jacket_cover_grade",
    label: "Jacket / Cover Grade",
  },
  { namespace: "vinyl", key: "condition", label: "Condition" },
  { namespace: "vinyl", key: "condition_notes", label: "Condition Notes" },
  { namespace: "CDs", key: "cd_grade", label: "CD Grade" },
  { namespace: "CDs", key: "inlay_condition", label: "Inlay Condition" },
] as const;

export type DescriptionMetafieldKey =
  (typeof DESCRIPTION_METAFIELDS)[number]["key"];

export type VinylMetafields = Record<DescriptionMetafieldKey, string>;

export type ProductMetafield = {
  namespace: string;
  key: string;
  value: string;
  referenceDisplayName?: string | null;
  referenceDisplayNames?: string[];
};

export function metafieldLookupKey(namespace: string, key: string): string {
  return `${namespace}.${key}`;
}

export function isSetMetafieldValue(
  value: string | undefined | null,
): value is string {
  return Boolean(value?.trim());
}

export function parseMetafieldValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        const parts = parsed
          .map((item) => String(item ?? "").trim())
          .filter(isSetMetafieldValue);
        return parts.join(", ");
      }
    } catch {
      // fall through to legacy string cleanup
    }
    return trimmed
      .replace(/[\[\]"]/g, "")
      .split(",")
      .map((part) => part.trim())
      .filter(isSetMetafieldValue)
      .join(", ");
  }

  if (trimmed.startsWith('"')) {
    try {
      return String(JSON.parse(trimmed)).trim();
    } catch {
      return trimmed.slice(1, -1).trim();
    }
  }

  return trimmed;
}

function isUnresolvedGid(value: string): boolean {
  return value.startsWith("gid://");
}

/** Prefer resolved metaobject/taxonomy labels over raw GID values. */
export function displayMetafieldValue(node: ProductMetafield): string {
  const fromReferences =
    node.referenceDisplayNames?.filter(isSetMetafieldValue);
  if (fromReferences?.length) return fromReferences.join(", ");

  if (isSetMetafieldValue(node.referenceDisplayName)) {
    return node.referenceDisplayName;
  }

  const parsed = parseMetafieldValue(node.value);
  if (!parsed) return "";

  const parts = parsed
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length > 0 && parts.every(isUnresolvedGid)) return "";

  const labels = parts.filter((part) => !isUnresolvedGid(part));
  return labels.length > 0 ? labels.join(", ") : parsed;
}

function gidsInMetafieldValue(raw: string): string[] {
  const trimmed = raw.trim();
  const gids: string[] = [];

  if (isUnresolvedGid(trimmed)) {
    gids.push(trimmed);
    return gids;
  }

  if (!trimmed.startsWith("[")) return gids;

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) return gids;
    for (const item of parsed) {
      const gid = String(item ?? "").trim();
      if (isUnresolvedGid(gid)) gids.push(gid);
    }
  } catch {
    // ignore
  }

  return gids;
}

export const METAOBJECT_DISPLAY_NAMES_QUERY = `#graphql
  query MetaobjectDisplayNames($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Metaobject {
        id
        displayName
      }
    }
  }
`;

async function resolveMetaobjectDisplayNames(
  graphql: GraphqlRequest,
  gids: string[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (gids.length === 0) return names;

  const response = await graphql(METAOBJECT_DISPLAY_NAMES_QUERY, {
    variables: { ids: gids },
  });
  const json = (await response.json()) as {
    data?: {
      nodes: ({ id?: string; displayName?: string | null } | null)[];
    };
    errors?: unknown;
  };

  for (const node of json.data?.nodes ?? []) {
    if (node?.id && isSetMetafieldValue(node.displayName)) {
      names.set(node.id, node.displayName);
    }
  }

  return names;
}

async function enrichMetafieldsWithMetaobjectNames(
  graphql: GraphqlRequest,
  metafields: ProductMetafield[],
): Promise<ProductMetafield[]> {
  const gids = [
    ...new Set(
      metafields.flatMap((node) => {
        if (displayMetafieldValue(node)) return [];
        return gidsInMetafieldValue(node.value);
      }),
    ),
  ];

  if (gids.length === 0) return metafields;

  const names = await resolveMetaobjectDisplayNames(graphql, gids);

  return metafields.map((node) => {
    if (displayMetafieldValue(node)) return node;

    const nodeGids = gidsInMetafieldValue(node.value);
    const resolved = nodeGids
      .map((gid) => names.get(gid))
      .filter(isSetMetafieldValue);
    if (resolved.length === 0) return node;

    return { ...node, referenceDisplayNames: resolved };
  });
}

function formatFieldValue(
  field: (typeof DESCRIPTION_METAFIELDS)[number],
  value: string,
): string {
  const suffix = "suffix" in field ? field.suffix : "";
  if (!suffix) return value;

  if (/rpm/i.test(value)) return value;
  return `${value}${suffix}`;
}

/** Index every metafield on the product; only selected keys are returned for rendering. */
export function indexAllMetafields(
  nodes: ProductMetafield[],
): Map<string, string> {
  const index = new Map<string, string>();

  for (const node of nodes) {
    index.set(
      metafieldLookupKey(node.namespace, node.key),
      displayMetafieldValue(node),
    );
  }

  return index;
}

/** Pull values for DESCRIPTION_METAFIELDS from the full metafield index. */
export function selectedMetafieldsFromAll(
  allMetafields: ProductMetafield[],
): VinylMetafields {
  const index = indexAllMetafields(allMetafields);
  const fields = Object.fromEntries(
    DESCRIPTION_METAFIELDS.map((field) => [field.key, ""]),
  ) as VinylMetafields;

  for (const field of DESCRIPTION_METAFIELDS) {
    const value = index
      .get(metafieldLookupKey(field.namespace, field.key))
      ?.trim();
    if (isSetMetafieldValue(value)) fields[field.key] = value;
  }

  return fields;
}

/** Drop the details block (current or legacy) and everything after it. */
export function stripRecordDetailsBlock(descriptionHtml: string): string {
  let html = descriptionHtml ?? "";
  for (const marker of [DETAILS_MARKER, LEGACY_HIDDEN_MARKER]) {
    const index = html.indexOf(marker);
    if (index !== -1) html = html.slice(0, index);
  }
  return html.trim();
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Shopify stores the same markup in more than one style (`<br />` or `<br>`,
 * line breaks between tags, escaped or bare `&`). Ignore those differences, or
 * the sync would treat a current product as out of date and rewrite it again.
 */
function comparableHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "<br>")
    .replace(/\s+/g, " ")
    .replace(/ ?(<[^>]+>) ?/g, "$1")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

function recordDetailLines(fields: VinylMetafields): string[] {
  const lines: string[] = [];

  for (const field of DESCRIPTION_METAFIELDS) {
    const value = fields[field.key]?.trim();
    if (!isSetMetafieldValue(value)) continue;
    lines.push(`• ${field.label}: ${escapeHtml(formatFieldValue(field, value))}`);
  }

  return lines;
}

function buildRecordDetailsBlock(fields: VinylMetafields): string {
  const lines = recordDetailLines(fields);
  if (lines.length === 0) return "";
  return `${DETAILS_MARKER}<strong>DETAILS:</strong><br />${lines.join("<br />")}</div>`;
}

/** Merchant-written HTML followed by the generated record details block. */
export function buildProductDescriptionHtml(
  currentDescriptionHtml: string,
  selectedFields: VinylMetafields,
): string | null {
  const cleaned = stripRecordDetailsBlock(currentDescriptionHtml);

  const detailsBlock = buildRecordDetailsBlock(selectedFields);
  if (!detailsBlock) {
    return cleaned === currentDescriptionHtml.trim() ? null : cleaned;
  }

  const next = `${cleaned}${detailsBlock}`;
  return comparableHtml(next) === comparableHtml(currentDescriptionHtml)
    ? null
    : next;
}

export const PRODUCT_METAFIELDS_QUERY = `#graphql
  query ProductMetafieldsPage($id: ID!, $cursor: String) {
    product(id: $id) {
      id
      title
      handle
      onlineStoreUrl
      descriptionHtml
      metafields(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          namespace
          key
          value
          reference {
            ... on Metaobject {
              displayName
            }
          }
          references(first: 20) {
            nodes {
              ... on Metaobject {
                displayName
              }
            }
          }
        }
      }
    }
  }
`;

type MetafieldGraphNode = {
  namespace: string;
  key: string;
  value: string;
  reference?: { displayName?: string | null } | null;
  references?: { nodes: { displayName?: string | null }[] };
};

function metafieldFromGraphNode(node: MetafieldGraphNode): ProductMetafield {
  return {
    namespace: node.namespace,
    key: node.key,
    value: node.value,
    referenceDisplayName: node.reference?.displayName ?? null,
    referenceDisplayNames: node.references?.nodes
      .map((ref) => ref.displayName)
      .filter(isSetMetafieldValue),
  };
}

type MetafieldsPage = {
  product: {
    id: string;
    title: string;
    handle?: string;
    /** Null when the product is not published to the Online Store. */
    onlineStoreUrl?: string | null;
    descriptionHtml: string;
    metafields: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: MetafieldGraphNode[];
    };
  } | null;
};

export type FetchedProduct = {
  title: string;
  handle: string;
  /** False only when Shopify says the product is not on the Online Store. */
  publishedOnOnlineStore: boolean;
  descriptionHtml: string;
  metafields: ProductMetafield[];
};

export type FetchProductResult =
  | { ok: true; product: FetchedProduct }
  | { ok: false; code: "product_not_found" | "graphql_errors"; message: string };

export async function fetchProductWithAllMetafields(
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>,
  productGid: string,
): Promise<FetchProductResult> {
  const allMetafields: ProductMetafield[] = [];
  let cursor: string | null = null;
  let title = "";
  let handle = "";
  let publishedOnOnlineStore = true;
  let descriptionHtml = "";

  do {
    const response = await graphql(PRODUCT_METAFIELDS_QUERY, {
      variables: { id: productGid, cursor },
    });
    const json = (await response.json()) as {
      data?: MetafieldsPage;
      errors?: unknown;
    };

    if (json.errors) {
      return {
        ok: false,
        code: "graphql_errors",
        message: JSON.stringify(json.errors),
      };
    }
    if (!json.data?.product) {
      return {
        ok: false,
        code: "product_not_found",
        message: `Product ${productGid} not found`,
      };
    }

    const product = json.data.product;
    title = product.title ?? "";
    handle = product.handle ?? "";
    publishedOnOnlineStore = product.onlineStoreUrl !== null;
    descriptionHtml = product.descriptionHtml ?? "";
    allMetafields.push(...product.metafields.nodes.map(metafieldFromGraphNode));

    cursor = product.metafields.pageInfo.hasNextPage
      ? product.metafields.pageInfo.endCursor
      : null;
  } while (cursor);

  const metafields = await enrichMetafieldsWithMetaobjectNames(
    graphql,
    allMetafields,
  );

  return {
    ok: true,
    product: {
      title,
      handle,
      publishedOnOnlineStore,
      descriptionHtml,
      metafields,
    },
  };
}

/** Product URL handles are capped here (matches the former Ablestar rule). */
export const MAX_HANDLE_LENGTH = 150;
/** How many `-N` suffixes to try when the desired handle is taken. */
const MAX_HANDLE_SUFFIX = 20;

/** Lowercase, hyphen-separated, ASCII-only URL handle, capped in length. */
export function handleizeForUrl(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_HANDLE_LENGTH)
    .replace(/-+$/g, "");
}

/**
 * The URL always follows the eBay title (`custom.ebay_title`), falling back to
 * the product title when it is blank. Returns "" when neither yields a handle.
 */
export function desiredHandleBase(
  productTitle: string,
  metafields: ProductMetafield[],
): string {
  const ebayTitle = indexAllMetafields(metafields)
    .get(metafieldLookupKey("custom", "ebay_title"))
    ?.trim();
  const fromEbay = isSetMetafieldValue(ebayTitle)
    ? handleizeForUrl(ebayTitle)
    : "";
  return fromEbay || handleizeForUrl(productTitle);
}

export const PRODUCT_BY_HANDLE_QUERY = `#graphql
  query ProductIdByHandle($handle: String!) {
    productByIdentifier(identifier: { handle: $handle }) {
      id
    }
  }
`;

export type HandleResolution =
  | { ok: true; handle: string | null }
  | { ok: false; message: string };

/**
 * Pick the handle this product should have: `base`, else `base-1`, `base-2`…
 * Another product keeping a handle (including sold, unpublished ones) pushes
 * this one to the next free suffix. Returns `handle: null` when nothing in
 * range is free, so the caller leaves the URL alone.
 */
export async function resolveAvailableHandle(
  graphql: GraphqlRequest,
  productGid: string,
  base: string,
  currentHandle: string,
): Promise<HandleResolution> {
  for (let n = 0; n <= MAX_HANDLE_SUFFIX; n += 1) {
    const candidate = n === 0 ? base : `${base}-${n}`;
    if (candidate === currentHandle) return { ok: true, handle: candidate };

    const response = await graphql(PRODUCT_BY_HANDLE_QUERY, {
      variables: { handle: candidate },
    });
    const json = (await response.json()) as {
      data?: { productByIdentifier?: { id: string } | null };
      errors?: unknown;
    };
    if (json.errors) {
      return { ok: false, message: JSON.stringify(json.errors) };
    }
    const owner = json.data?.productByIdentifier?.id;
    if (!owner || owner === productGid) return { ok: true, handle: candidate };
  }
  return { ok: true, handle: null };
}

export const PRODUCT_UPDATE_MUTATION = `#graphql
  mutation UpdateProductDescription($input: ProductInput!) {
    productUpdate(input: $input) {
      product {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

export type GraphqlRequest = (
  query: string,
  options?: { variables?: Record<string, unknown> },
) => Promise<Response>;

export const URL_REDIRECTS_QUERY = `#graphql
  query UrlRedirectsByQuery($query: String!, $after: String) {
    urlRedirects(first: 100, after: $after, query: $query) {
      nodes {
        id
        path
        target
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
`;

export const URL_REDIRECT_UPDATE_MUTATION = `#graphql
  mutation UrlRedirectRepoint($id: ID!, $urlRedirect: UrlRedirectInput!) {
    urlRedirectUpdate(id: $id, urlRedirect: $urlRedirect) {
      urlRedirect {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

export const URL_REDIRECT_DELETE_MUTATION = `#graphql
  mutation UrlRedirectDelete($id: ID!) {
    urlRedirectDelete(id: $id) {
      deletedUrlRedirectId
      userErrors {
        field
        message
      }
    }
  }
`;

/** Redirect pages to read per lookup (100 each); a product never has this many. */
const MAX_REDIRECT_PAGES = 5;

type RedirectNode = { id: string; path: string; target: string };

export type FlattenRedirectsResult =
  | { ok: true; repointed: number; removed: number }
  | { ok: false; message: string; repointed: number; removed: number };

/** Search values are quoted; drop characters that could break out of the quotes. */
function quotedSearchValue(value: string): string {
  return `"${value.replace(/["\\]/g, "")}"`;
}

async function findRedirects(
  graphql: GraphqlRequest,
  field: "path" | "target",
  value: string,
): Promise<{ ok: true; nodes: RedirectNode[] } | { ok: false; message: string }> {
  const nodes: RedirectNode[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_REDIRECT_PAGES; page += 1) {
    const response = await graphql(URL_REDIRECTS_QUERY, {
      variables: { query: `${field}:${quotedSearchValue(value)}`, after },
    });
    const json = (await response.json()) as {
      data?: {
        urlRedirects?: {
          nodes: RedirectNode[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
      errors?: unknown;
    };
    if (json.errors) {
      return { ok: false, message: JSON.stringify(json.errors) };
    }
    const connection = json.data?.urlRedirects;
    if (!connection) break;
    // The search is fuzzy, so only keep exact matches.
    for (const node of connection.nodes) {
      if (node[field] === value) nodes.push(node);
    }
    if (!connection.pageInfo.hasNextPage) break;
    after = connection.pageInfo.endCursor;
  }
  return { ok: true, nodes };
}

/**
 * After a product's handle changes, keep every old URL one hop from the page:
 * redirects that pointed at the old handle are repointed at the new one, and
 * any redirect *from* the new handle (left over from an earlier rename) is
 * deleted so it cannot shadow the live product. Shopify only adds the single
 * old → new redirect itself, so without this old links turn into chains.
 *
 * Best effort. Needs `read_online_store_navigation` and
 * `write_online_store_navigation`; without them it reports `ok: false` and the
 * caller carries on.
 */
export async function flattenRedirectsAfterHandleChange(
  graphql: GraphqlRequest,
  handles: { oldHandle: string; newHandle: string },
  options: { repoint?: boolean } = {},
): Promise<FlattenRedirectsResult> {
  const repoint = options.repoint ?? true;
  const oldPath = `/products/${handles.oldHandle}`;
  const newPath = `/products/${handles.newHandle}`;
  let repointed = 0;
  let removed = 0;
  if (!handles.oldHandle || oldPath === newPath) {
    return { ok: true, repointed, removed };
  }

  const fail = (message: string): FlattenRedirectsResult => ({
    ok: false,
    message,
    repointed,
    removed,
  });

  async function deleteRedirect(id: string): Promise<string | null> {
    const response = await graphql(URL_REDIRECT_DELETE_MUTATION, {
      variables: { id },
    });
    const json = (await response.json()) as {
      data?: { urlRedirectDelete?: { userErrors: { message: string }[] } };
      errors?: unknown;
    };
    if (json.errors) return JSON.stringify(json.errors);
    const userErrors = json.data?.urlRedirectDelete?.userErrors ?? [];
    return userErrors.length > 0
      ? userErrors.map((e) => e.message).join("; ")
      : null;
  }

  // Skipped for unpublished products: only the shadow cleanup below applies.
  const pointingAtOld = repoint
    ? await findRedirects(graphql, "target", oldPath)
    : { ok: true as const, nodes: [] as RedirectNode[] };
  if (!pointingAtOld.ok) return fail(pointingAtOld.message);

  const deleted = new Set<string>();
  for (const redirect of pointingAtOld.nodes) {
    if (redirect.path === newPath) {
      // new → old would now loop onto the live page: remove it.
      const error = await deleteRedirect(redirect.id);
      if (error) return fail(error);
      deleted.add(redirect.id);
      removed += 1;
      continue;
    }
    const response = await graphql(URL_REDIRECT_UPDATE_MUTATION, {
      variables: { id: redirect.id, urlRedirect: { target: newPath } },
    });
    const json = (await response.json()) as {
      data?: { urlRedirectUpdate?: { userErrors: { message: string }[] } };
      errors?: unknown;
    };
    if (json.errors) return fail(JSON.stringify(json.errors));
    const userErrors = json.data?.urlRedirectUpdate?.userErrors ?? [];
    if (userErrors.length > 0) {
      return fail(userErrors.map((e) => e.message).join("; "));
    }
    repointed += 1;
  }

  const shadowing = await findRedirects(graphql, "path", newPath);
  if (!shadowing.ok) return fail(shadowing.message);
  for (const redirect of shadowing.nodes) {
    if (deleted.has(redirect.id)) continue;
    const error = await deleteRedirect(redirect.id);
    if (error) return fail(error);
    removed += 1;
  }

  return { ok: true, repointed, removed };
}

export type DescriptionSyncResult =
  | { outcome: "updated" }
  | { outcome: "skipped" }
  | { outcome: "error"; message: string; code?: string };

export type ProductSyncPlan =
  | {
      ok: true;
      product: FetchedProduct;
      /** Null when the description is already current. */
      nextDescription: string | null;
      /** Null when the handle is already current. */
      nextHandle: string | null;
    }
  | { ok: false; code: string; message: string };

/** Read a product and work out what a sync would change. Writes nothing. */
export async function planProductSync(
  graphql: GraphqlRequest,
  productGid: string,
): Promise<ProductSyncPlan> {
  const fetched = await fetchProductWithAllMetafields(graphql, productGid);
  if (!fetched.ok) return fetched;
  const productData = fetched.product;

  const selectedFields = selectedMetafieldsFromAll(productData.metafields);
  const nextDescription = buildProductDescriptionHtml(
    productData.descriptionHtml ?? "",
    selectedFields,
  );

  // The handle always follows the eBay title, published or not, so it is
  // already right the moment a product goes live. Only published products get
  // a redirect from the old URL: an unpublished one has no public URL to keep.
  let nextHandle: string | null = null;
  const handleBase = desiredHandleBase(
    productData.title,
    productData.metafields,
  );
  if (handleBase) {
    const resolution = await resolveAvailableHandle(
      graphql,
      productGid,
      handleBase,
      productData.handle,
    );
    if (!resolution.ok) {
      return {
        ok: false,
        code: "graphql_errors",
        message: resolution.message,
      };
    }
    if (resolution.handle && resolution.handle !== productData.handle) {
      nextHandle = resolution.handle;
    }
  }

  return { ok: true, product: productData, nextDescription, nextHandle };
}

/**
 * Fetch all metafields, then rebuild descriptionHtml and the URL handle
 * (from the eBay title, else the product title), writing one productUpdate
 * only when something changed. Handle changes leave a redirect from the old URL.
 */
export async function syncProductDescription(
  graphql: GraphqlRequest,
  productGid: string,
  options?: { dryRun?: boolean },
): Promise<DescriptionSyncResult> {
  const plan = await planProductSync(graphql, productGid);
  if (!plan.ok) {
    return { outcome: "error", code: plan.code, message: plan.message };
  }
  const { product: productData, nextDescription, nextHandle } = plan;

  if (nextDescription === null && nextHandle === null) {
    return { outcome: "skipped" };
  }

  if (options?.dryRun) return { outcome: "updated" };

  const input: Record<string, unknown> = { id: productGid };
  if (nextDescription !== null) input.descriptionHtml = nextDescription;
  if (nextHandle !== null) {
    input.handle = nextHandle;
    input.redirectNewHandle = productData.publishedOnOnlineStore;
  }

  const updateResponse = await graphql(PRODUCT_UPDATE_MUTATION, {
    variables: { input },
  });

  const updateJson = (await updateResponse.json()) as {
    data?: {
      productUpdate?: {
        userErrors: { field: string[]; message: string }[];
      };
    };
    errors?: unknown;
  };

  if (updateJson.errors) {
    return {
      outcome: "error",
      code: "graphql_errors",
      message: JSON.stringify(updateJson.errors),
    };
  }

  const userErrors = updateJson.data?.productUpdate?.userErrors ?? [];
  if (userErrors.length > 0) {
    return {
      outcome: "error",
      code: "user_errors",
      message: userErrors.map((e) => e.message).join("; "),
    };
  }

  // "n/a" when the handle did not change, "failed" when flattening could not run.
  let redirects = "n/a";
  if (nextHandle !== null) {
    // The handle is already changed, so a redirect problem must not fail the
    // sync (or trigger a retry). Log it and move on.
    redirects = "failed";
    try {
      const flattened = await flattenRedirectsAfterHandleChange(
        graphql,
        { oldHandle: productData.handle, newHandle: nextHandle },
        // An unpublished product has no live page to point old links at.
        { repoint: productData.publishedOnOnlineStore },
      );
      if (flattened.ok) {
        redirects = `repointed:${flattened.repointed},removed:${flattened.removed}`;
      } else {
        log.warn({
          message: "Redirect flatten skipped",
          component: "product-description",
          resourceId: productGid,
          reason: flattened.message,
        });
      }
    } catch (error) {
      log.warn({
        message: "Redirect flatten failed",
        component: "product-description",
        resourceId: productGid,
        error,
      });
    }
  }

  // One short line per product that actually changed (skips are already
  // covered by the worker's "webhook completed" line). Fixed fields only, so
  // each line stays well under 1 KB.
  log.info({
    message: "product synced",
    component: "product-description",
    resourceId: productGid,
    changes: [
      nextDescription !== null ? "description" : null,
      nextHandle !== null ? "handle" : null,
    ]
      .filter(Boolean)
      .join("+"),
    handle:
      nextHandle !== null ? `${productData.handle}->${nextHandle}` : undefined,
    published: productData.publishedOnOnlineStore,
    redirects,
  });

  return { outcome: "updated" };
}
