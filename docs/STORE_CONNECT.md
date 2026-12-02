# Store Connect

A brand connects its online store so student tdc codes work at checkout and orders that use them show up as sales.
One connection per brand (`BrandStoreConnection`, unique on `brand`), on one platform at a time: Shopify,
WooCommerce or a custom website. To switch platform the brand disconnects first.

## Switches

- `STORE_CONNECT_ENABLED=true` (and `STORE_CREDENTIALS_KEY`): the kill switch. Off = the Store Connect page and
  routes, WooCommerce (keys, coupons, webhooks) and the signed order API are off, whatever the flags say.
- **The kill switch does not cover the tdc Shopify app's server-to-server routes (`/api/shopify-app/*`: link,
  orders, discounts, uninstall, compliance): the Shopify app review (149610) depends on them working at all times.**
- Flag `storeConnectV1` (per brand, off): the brand portal's Store Connect page and its routes.
- Flag `storeConnectWooPlugin` (per brand, off): the "tdc for WooCommerce" WordPress plugin path (Connect Key and
  zip). Off until the plugin is tested on a real WordPress.

## Platforms

| | how it connects | codes | orders |
|---|---|---|---|
| Shopify | the tdc Shopify app (`E:\Development\shopify_tdc`), linked to the brand on tdc's own sign-in page (ticket flow) | created by the app (Admin API); the server never holds a Shopify token | `orders/create`, `orders/updated` → the app → `POST /api/shopify-app/order-webhook` |
| WooCommerce | WooCommerce's app authorisation (`/wc-auth/v1/authorize`) or REST keys by hand | single-use coupons through the store's REST API | the store's `order.updated` webhook (X-WC-Webhook-Signature), the order read back from the store |
| WooCommerce plugin | `integrations/wordpress/tdc-for-woocommerce` (zip from the portal) + a one-time Connect Key | checked with tdc at checkout (`codes/validate`) | the plugin calls the signed order API at checkout and on every status change |
| Custom website | public key + secret (shown once; rotate, revoke) | checked with tdc at checkout (`codes/validate`) | the signed order API |

## The one order pipeline (`services/storeOrders.js`)

- One `StoreOrderEvent` per connection + order id (unique): retries and resends never count twice.
- Counted once, when the money is in. Cash on delivery (COD) is the main way to pay in Pakistan:
  - Shopify: `financial_status` "paid" (not "partially_paid"), or a COD order (`payment_gateway_names` has cash on
    delivery / cod / manual) once `fulfillment_status` is "fulfilled" (orders/updated brings it).
  - WooCommerce: processing or completed; a COD order (`payment_method` "cod") only at completed.
  - API: `status` "paid" or "completed"; with `paymentMethod: "cod"` only "completed".
- Cancelled / refunded before it counted: never counted. Cancelled / refunded after: the event is kept with
  `outcome: "reversed"`, its offer redemptions get `reversedAt` (brandSales, business analytics and the Shopify app's
  ROI leave them out), a loyalty visit it earned is reversed, the code stays used. Test orders are kept, never counted.
- An unpaid order holds its codes (`PromoCode.storeClaim`): other orders and `codes/validate` see them as `in_use`;
  counted when that order is paid; released when it is cancelled. A hold lasts 48 hours, a COD hold 7 days; after
  that a DIFFERENT order may use the code, and the original order still counts later if nobody did.
- A sale: **bill** = the order subtotal before any discount (WooCommerce line items' subtotals, Shopify
  `total_line_items_price`, the API's `subtotal`), else total + the code's discount. **Saved** = the actual discount
  for the code on the order; the code's % of the bill only when the order has no discount data for it.
- `services/brandSales.js` stays the one revenue source (the pipeline writes offer redemptions it reads).

## Codes on the store (`services/storeCodes.js`)

Same rule everywhere: the code is created on the store with one retry. If the store still refuses it, the code is not
issued (status cancelled, `storeSync.status` failed), the student is asked to try again, the brand sees a warning,
and the code sync table offers Retry.

## Signed order API (`/api/v1/store`)

- `POST /orders` `{ orderId, codes: ["X"] | [{ code, discount }], total, subtotal?, discount?, currency?, status? (paid|completed|pending|cancelled|refunded), paymentMethod? ("cod": counts at completed), createdAt?, test? }`
- `GET /codes/validate?code=X[&orderId=]` → `{ valid, discountPercent, expiresAt }` or `{ valid: false, reason }`
- Headers `X-TDC-Key`, `X-TDC-Timestamp` (unix seconds, within 5 minutes), `X-TDC-Signature` = hex
  HMAC-SHA256(secret, `"<timestamp>.<METHOD>.<path with query>.<raw body>"`). Rate limited per key
  (`STORE_API_RATE_LIMIT` a minute, default 120). The first valid signed request turns the connection Connected.

## Environment (names only)

Server: `STORE_CONNECT_ENABLED`, `STORE_CREDENTIALS_KEY`, `PUBLIC_BASE_URL`, `BRAND_PORTAL_URL`, `SHOPIFY_APP_API_KEY`,
`SHOPIFY_APP_REMIX_URL`, `SHOPIFY_CONNECT_ORIGIN`, `SHOPIFY_APP_HANDLE`, `SHOPIFY_INSTALL_URL` (empty: the portal says
"Shopify app pending approval"), optional `STORE_API_RATE_LIMIT`. Shopify app host: `SCOPES=read_orders,write_discounts`.

## Tests

- `node tests/store-connect/run.js` (fake Mongo): everything above.
- `tests/shopify-review-149610/run.cjs` needs a replica set (the link confirm runs in a transaction): point
  `TDC_TEST_MONGO_PORT` at a disposable one, e.g. `mongodb-memory-server`'s `MongoMemoryReplSet` (one node,
  wiredTiger), and run the file with node. Never a real database.
- Data: `node -r ./scripts/preload-dns.js scripts/migrate-store-platform.js` (dry run; `--apply`, `--reverse <id>`),
  with Railway's variables: `railway run node -r ./scripts/preload-dns.js scripts/migrate-store-platform.js`.
