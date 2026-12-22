# Backfill product descriptions

Products normally sync when they are created or updated. After a change to the description format, products nobody edits keep the old block. This script runs the same sync (`syncProductDescription`) over every **active** product, or over every product with `--all-statuses`.

## Before running

1. The matching `record-loft-theme` change is live, and this repo's worker is deployed. An older worker does not know the new block and would add a second one.
2. A local `.env` has the production `DATABASE_URL`, `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SCOPES` and `SHOPIFY_APP_URL` (same values as Cloud Run). The Shopify token comes from the offline session in Postgres. Never commit `.env`.
3. `yarn install` and `yarn prisma generate` have been run.

## Steps

Nothing is written without `--write`.

```sh
# 1. List what would change
yarn backfill:descriptions --shop YOUR_SHOP.myshopify.com

# 2. One product, then check the storefront, Shop app and admin
yarn backfill:descriptions --shop YOUR_SHOP.myshopify.com --product 1234567890 --write

# 3. A small batch
yarn backfill:descriptions --shop YOUR_SHOP.myshopify.com --limit 20 --write

# 4. The remaining active products
yarn backfill:descriptions --shop YOUR_SHOP.myshopify.com --write

# 5. Draft, archived and unlisted products too
yarn backfill:descriptions --shop YOUR_SHOP.myshopify.com --all-statuses --write
```

After step 2, Log Explorer should show one `webhook completed` line for the product and no `product synced` line from the worker.

## Removing the old hidden block handling

The worker (`LEGACY_HIDDEN_MARKER`) and the theme (`sections/product.liquid`) still recognize the older `display: none` block. Remove that only once this dry run reports 0 to update, 0 held and 0 failed:

```sh
yarn backfill:descriptions --shop YOUR_SHOP.myshopify.com --all-statuses
```

Held products may still have the old block. Review their URL changes, then run with `--allow-url-changes --write`. If the handling goes too early, the worker keeps an old block as if it were merchant text and adds a second one after it.

## What it does

- **Safe to rerun.** Products that are already current are skipped, so a stopped run can be started again.
- **Reads each product back after saving**, and stops if it still looks out of date. The worker skips the echoed `products/update` only when the stored HTML matches (ignoring formatting such as `<br>` or `<br />`); if Shopify changed anything else, the worker would keep rewriting the product.
- **Holds URL changes.** The sync also keeps handles matched to the eBay title. Products whose URL would change are listed and left alone, unless you pass `--allow-url-changes`.
- **Leaves room for live webhooks.** One product at a time, pausing while less than half of Shopify's rate limit is left. Throttled requests are retried.
- **Stops after five failures in a row**, and lists every failure at the end.

Products that Shopify Collective partners already imported do not pick up the new description. Only cost price and inventory sync continuously.
