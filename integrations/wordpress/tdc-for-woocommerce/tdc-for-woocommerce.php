<?php
/**
 * Plugin Name: tdc for WooCommerce
 * Description: Connects your WooCommerce store to tdc (The Deft Crew): student tdc codes work at checkout and paid orders that used one are reported to tdc, so your tdc dashboard shows orders, revenue and redemptions. Use it when WooCommerce's own connection (Store Connect > WooCommerce) can't reach your store.
 * Version: 1.0.0
 * Requires at least: 6.0
 * Requires PHP: 7.4
 * WC requires at least: 7.0
 * Author: tdc
 * License: GPLv2 or later
 *
 * What it sends to tdc: the order number, its status, totals, currency and the discount codes on it. Only orders
 * that used a discount code are sent. No customer name, e-mail, address or phone ever leaves your store.
 * Every request is signed (HMAC-SHA256) with the secret in your Connect Key; the key is stored in your WordPress
 * options and never shown again after saving.
 */

if (!defined('ABSPATH')) {
    exit;
}

final class TDC_For_WooCommerce
{
    const OPTION = 'tdc_wc_connect_key';
    const RETRY_HOOK = 'tdc_wc_retry_order';
    const VERSION = '1.0.0';

    public static function init()
    {
        add_action('admin_menu', array(__CLASS__, 'menu'));
        add_action('admin_post_tdc_wc_save', array(__CLASS__, 'save'));
        add_action('admin_post_tdc_wc_test', array(__CLASS__, 'send_test'));
        add_filter('woocommerce_get_shop_coupon_data', array(__CLASS__, 'virtual_coupon'), 10, 3);
        add_action('woocommerce_order_status_changed', array(__CLASS__, 'order_changed'), 10, 4);
        // the moment an order is created (classic and block checkout): tdc holds the code for this order at once, so
        // the same code can't be used on a second order before this one is paid
        add_action('woocommerce_checkout_order_processed', array(__CLASS__, 'order_created'), 10, 3);
        add_action('woocommerce_store_api_checkout_order_processed', array(__CLASS__, 'order_created_blocks'), 10, 1);
        add_action(self::RETRY_HOOK, array(__CLASS__, 'retry_order'), 10, 2);
    }

    /** "tdc1.<key>.<secret>.<base64url api base>" → array(key, secret, api) or null */
    public static function parse_key($raw)
    {
        $parts = explode('.', trim((string) $raw));
        if (count($parts) !== 4 || $parts[0] !== 'tdc1') {
            return null;
        }
        if (!preg_match('/^tdc_pk_[a-f0-9]{32}$/', $parts[1]) || !preg_match('/^tdc_sk_[a-f0-9]{64}$/', $parts[2])) {
            return null;
        }
        $api = base64_decode(strtr($parts[3], '-_', '+/'), true);
        if (!$api || strpos($api, 'https://') !== 0) {
            return null;
        }
        return array('key' => $parts[1], 'secret' => $parts[2], 'api' => rtrim($api, '/'));
    }

    private static function creds()
    {
        return self::parse_key(get_option(self::OPTION, ''));
    }

    /** a signed request to tdc → array(status, body array) or WP_Error */
    private static function request($method, $path_and_query, $payload = null)
    {
        $c = self::creds();
        if (!$c) {
            return new WP_Error('tdc_not_connected', 'Paste your tdc Connect Key first.');
        }
        $url = $c['api'] . $path_and_query;
        $path = wp_parse_url($url, PHP_URL_PATH);
        $query = wp_parse_url($url, PHP_URL_QUERY);
        $signed_path = $path . ($query ? '?' . $query : '');
        $body = $payload === null ? '' : wp_json_encode($payload);
        $ts = (string) time();
        $sig = hash_hmac('sha256', $ts . '.' . $method . '.' . $signed_path . '.' . $body, $c['secret']);
        $args = array(
            'method' => $method,
            'timeout' => 8,
            'headers' => array(
                'Content-Type' => 'application/json',
                'X-TDC-Key' => $c['key'],
                'X-TDC-Timestamp' => $ts,
                'X-TDC-Signature' => $sig,
                'User-Agent' => 'tdc-for-woocommerce/' . self::VERSION,
            ),
        );
        if ($payload !== null) {
            $args['body'] = $body;
        }
        $res = wp_remote_request($url, $args);
        if (is_wp_error($res)) {
            return $res;
        }
        $data = json_decode(wp_remote_retrieve_body($res), true);
        return array((int) wp_remote_retrieve_response_code($res), is_array($data) ? $data : array());
    }

    // ---------- tdc codes at checkout ----------
    /** a code that isn't a coupon in this store, but is a valid tdc code: a single-use percentage coupon */
    public static function virtual_coupon($data, $code, $coupon)
    {
        if ($data !== false && $data !== null) {
            return $data;
        }
        $code = strtoupper(trim((string) $code));
        if (!preg_match('/^[A-Z0-9_-]{3,40}$/', $code) || !self::creds()) {
            return $data;
        }
        if (function_exists('wc_get_coupon_id_by_code') && wc_get_coupon_id_by_code($code)) {
            return $data; // a real coupon of the store wins
        }
        $cache = 'tdc_wc_code_' . md5($code);
        $found = get_transient($cache);
        if ($found === false) {
            $r = self::request('GET', '/codes/validate?code=' . rawurlencode($code));
            $found = (!is_wp_error($r) && $r[0] === 200 && !empty($r[1]['valid'])) ? $r[1] : array('valid' => false);
            set_transient($cache, $found, 60);
        }
        if (empty($found['valid'])) {
            return $data;
        }
        $coupon_data = array(
            'code' => $code,
            'discount_type' => 'percent',
            'amount' => (float) $found['discountPercent'],
            'individual_use' => true,
            'usage_limit' => 1,
            'usage_limit_per_user' => 1,
            'description' => 'tdc student discount',
        );
        if (!empty($found['expiresAt'])) {
            $coupon_data['date_expires'] = strtotime($found['expiresAt']);
        }
        return $coupon_data;
    }

    // ---------- orders ----------
    private static function payload($order, $test = false)
    {
        $status = $order->get_status();
        $method = (string) $order->get_payment_method();
        // cash on delivery: "processing" only means accepted; tdc counts it at "completed" (delivered and paid)
        $cod = $method === 'cod';
        $paid = $cod ? $status === 'completed' : in_array($status, array('processing', 'completed'), true);
        $cancelled = in_array($status, array('cancelled', 'refunded', 'failed'), true);
        $codes = array();
        foreach ($order->get_items('coupon') as $item) {
            $codes[] = array('code' => strtoupper($item->get_code()), 'discount' => (float) $item->get_discount());
        }
        $created = $order->get_date_created();
        return array(
            'orderId' => (string) $order->get_id(),
            'codes' => $codes,
            'total' => (float) $order->get_total(),
            'subtotal' => (float) $order->get_subtotal(),
            'discount' => (float) $order->get_discount_total(),
            'currency' => $order->get_currency(),
            'paymentMethod' => $method,
            // refunded after it counted: tdc reverses the sale
            'status' => $status === 'refunded' ? 'refunded' : ($cancelled ? 'cancelled' : ($paid ? ($status === 'completed' ? 'completed' : 'paid') : 'pending')),
            'createdAt' => $created ? $created->date('c') : null,
            'test' => $test,
        );
    }

    public static function order_created($order_id, $posted_data = array(), $order = null)
    {
        $order = $order ?: wc_get_order($order_id);
        if (!$order || !self::creds() || !count($order->get_items('coupon'))) {
            return;
        }
        foreach ($order->get_items('coupon') as $item) {
            delete_transient('tdc_wc_code_' . md5(strtoupper($item->get_code()))); // the next check asks tdc again
        }
        self::send_order($order, 1); // idempotent on orderId: later status changes send the same order again
    }

    public static function order_created_blocks($order)
    {
        if ($order) {
            self::order_created($order->get_id(), array(), $order);
        }
    }

    public static function order_changed($order_id, $from, $to, $order = null)
    {
        $order = $order ?: wc_get_order($order_id);
        if (!$order || !self::creds() || !count($order->get_items('coupon'))) {
            return; // only orders that used a discount code are sent
        }
        self::send_order($order, 1);
    }

    private static function send_order($order, $attempt)
    {
        $r = self::request('POST', '/orders', self::payload($order));
        $ok = !is_wp_error($r) && $r[0] >= 200 && $r[0] < 300;
        if (!$ok && $attempt < 3 && (is_wp_error($r) || $r[0] >= 500 || $r[0] === 429)) {
            wp_schedule_single_event(time() + 300 * $attempt, self::RETRY_HOOK, array($order->get_id(), $attempt + 1));
        }
        update_option('tdc_wc_last_result', array(
            'at' => time(),
            'order' => (string) $order->get_id(),
            'ok' => $ok,
            'message' => is_wp_error($r) ? $r->get_error_message() : (isset($r[1]['message']) ? $r[1]['message'] : (string) $r[0]),
        ), false);
    }

    public static function retry_order($order_id, $attempt)
    {
        $order = wc_get_order($order_id);
        if ($order) {
            self::send_order($order, (int) $attempt);
        }
    }

    // ---------- settings ----------
    public static function menu()
    {
        add_submenu_page('woocommerce', 'tdc', 'tdc', 'manage_woocommerce', 'tdc-for-woocommerce', array(__CLASS__, 'page'));
    }

    public static function page()
    {
        if (!current_user_can('manage_woocommerce')) {
            return;
        }
        $c = self::creds();
        $last = get_option('tdc_wc_last_result');
        echo '<div class="wrap"><h1>tdc for WooCommerce</h1>';
        if (isset($_GET['tdc_msg'])) {
            echo '<div class="notice notice-info"><p>' . esc_html(sanitize_text_field(wp_unslash($_GET['tdc_msg']))) . '</p></div>';
        }
        echo '<p>Paste the Connect Key from the tdc brand portal (Store Connect &gt; WooCommerce &gt; plugin). It is shown there only once.</p>';
        echo '<form method="post" action="' . esc_url(admin_url('admin-post.php')) . '">';
        wp_nonce_field('tdc_wc_save');
        echo '<input type="hidden" name="action" value="tdc_wc_save">';
        echo '<p><input type="password" name="connect_key" class="large-text" autocomplete="off" placeholder="' . ($c ? 'Connected (' . esc_attr($c['key']) . '). Paste a new key to replace it.' : 'tdc1....') . '"></p>';
        submit_button($c ? 'Replace key' : 'Connect');
        echo '</form>';
        if ($c) {
            echo '<form method="post" action="' . esc_url(admin_url('admin-post.php')) . '">';
            wp_nonce_field('tdc_wc_test');
            echo '<input type="hidden" name="action" value="tdc_wc_test">';
            submit_button('Send test order', 'secondary');
            echo '</form>';
        }
        if (is_array($last)) {
            echo '<p>Last order sent: #' . esc_html($last['order']) . ' ' . ($last['ok'] ? 'accepted' : 'not accepted: ' . esc_html($last['message'])) . ' (' . esc_html(gmdate('Y-m-d H:i', (int) $last['at'])) . ' UTC)</p>';
        }
        echo '</div>';
    }

    public static function save()
    {
        if (!current_user_can('manage_woocommerce') || !check_admin_referer('tdc_wc_save')) {
            wp_die('Not allowed');
        }
        $raw = isset($_POST['connect_key']) ? trim(sanitize_text_field(wp_unslash($_POST['connect_key']))) : '';
        $msg = 'Nothing changed.';
        if ($raw !== '') {
            if (self::parse_key($raw)) {
                update_option(self::OPTION, $raw, false);
                $msg = 'Connected. Use "Send test order" to check it.';
            } else {
                $msg = 'That is not a tdc Connect Key. Copy it again from the tdc brand portal.';
            }
        }
        wp_safe_redirect(add_query_arg('tdc_msg', rawurlencode($msg), admin_url('admin.php?page=tdc-for-woocommerce')));
        exit;
    }

    public static function send_test()
    {
        if (!current_user_can('manage_woocommerce') || !check_admin_referer('tdc_wc_test')) {
            wp_die('Not allowed');
        }
        $r = self::request('POST', '/orders', array('orderId' => 'wp-test-' . time(), 'codes' => array('TDCTEST'), 'total' => 1000, 'currency' => get_woocommerce_currency(), 'status' => 'paid', 'test' => true));
        if (is_wp_error($r)) {
            $msg = 'tdc could not be reached: ' . $r->get_error_message();
        } elseif ($r[0] >= 200 && $r[0] < 300) {
            $msg = 'Test order accepted. It shows in the tdc portal event log (marked test).';
        } else {
            $msg = 'Not accepted: ' . (isset($r[1]['message']) ? $r[1]['message'] : $r[0]);
        }
        wp_safe_redirect(add_query_arg('tdc_msg', rawurlencode($msg), admin_url('admin.php?page=tdc-for-woocommerce')));
        exit;
    }
}

TDC_For_WooCommerce::init();
register_uninstall_hook(__FILE__, 'tdc_wc_uninstall');
function tdc_wc_uninstall()
{
    delete_option('tdc_wc_connect_key');
    delete_option('tdc_wc_last_result');
}
