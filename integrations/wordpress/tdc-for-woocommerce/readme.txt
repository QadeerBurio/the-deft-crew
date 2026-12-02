=== tdc for WooCommerce ===
Requires at least: 6.0
Requires PHP: 7.4
Stable tag: 1.0.0
License: GPLv2 or later

Student tdc codes at your WooCommerce checkout, and tdc orders reported to your tdc dashboard.

== Description ==

Use this plugin when WooCommerce's own connection (tdc brand portal > Store Connect > WooCommerce) can't reach your
store, for example with "Plain" permalinks, a security plugin that blocks the WooCommerce REST API, or no HTTPS.

* A student's tdc code works at checkout as a single-use percentage discount (the plugin checks it with tdc).
* Orders that used a discount code are reported to tdc (order number, status, totals, currency, codes). Nothing
  about the customer is sent.
* Every request is signed with the secret in your Connect Key (HMAC-SHA256, 5-minute window).

== Installation ==

1. tdc brand portal > Store Connect > WooCommerce > "Use the plugin instead": copy the Connect Key (shown once) and
   download the plugin.
2. WordPress > Plugins > Add New > Upload Plugin: choose the zip, install, activate.
3. WooCommerce > tdc: paste the Connect Key, Connect, then "Send test order".
4. The tdc portal shows Connected after the first order (or test order) arrives.
