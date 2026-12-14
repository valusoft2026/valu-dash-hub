// Wi-Fi: the saved network (NVS); Improv Wi-Fi over the USB serial port (the hub's "Install" button — ESP Web Tools —
// asks for the network right after flashing); and, when nothing is saved or the saved network can't be joined for
// 2 minutes, an open access point "Valu Speaker setup" with a small page at http://192.168.4.1.
#include <string.h>
#include <stdio.h>
#include <stdarg.h>
#include <stdlib.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"
#include "freertos/event_groups.h"
#include "esp_wifi.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_log.h"
#include "esp_heap_caps.h"
#include "esp_mac.h"
#include "esp_system.h"
#include "esp_http_server.h"
#include "esp_timer.h"
#include "lwip/sockets.h"
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#include "app.h"

static const char *TAG = "wifi";
static EventGroupHandle_t ev;
#define UP BIT0
#define FAIL BIT1
static volatile bool trying, ap_on;
static volatile int last_reason;
static void voice_raw_tone_task(void *a) { extern void voice_raw_tone(void); voice_raw_tone(); vTaskDelete(NULL); }
static void ap_config(void);
static esp_timer_handle_t retry;
static void retry_now(void *a) { if (!trying && !ap_on && !wifi_up()) esp_wifi_connect(); }

/// what a disconnect reason means, in words (also shown on the screen)
static const char *reason_text(int r) {
    switch (r) {
    case WIFI_REASON_NO_AP_FOUND: return "Network not found - 5 GHz only, or a typo in the name?";        // 201
    case WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT: case WIFI_REASON_AUTH_FAIL: case WIFI_REASON_ASSOC_FAIL:     // 15 / 202 / 203
    case WIFI_REASON_HANDSHAKE_TIMEOUT: case WIFI_REASON_802_1X_AUTH_FAILED:                               // 204
    case WIFI_REASON_NO_AP_FOUND_W_COMPATIBLE_SECURITY: case WIFI_REASON_NO_AP_FOUND_IN_AUTHMODE_THRESHOLD:
        return "Wrong password, or the network is WPA3-only";
    case WIFI_REASON_NO_AP_FOUND_IN_RSSI_THRESHOLD: return "Network too far away";
    case WIFI_REASON_AUTH_EXPIRE: return "Router refused it - use a 2.4 GHz / WPA2 network";           // 2
    case WIFI_REASON_BEACON_TIMEOUT: return "Network stopped answering";
    default: return "Couldn't join the network";
    }
}
static SemaphoreHandle_t logm;

bool wifi_up(void) { return ev && (xEventGroupGetBits(ev) & UP); }
void wifi_wait(void) { xEventGroupWaitBits(ev, UP, pdFALSE, pdTRUE, portMAX_DELAY); }
void wifi_mac(char o[18]) { uint8_t m[6]; esp_wifi_get_mac(WIFI_IF_STA, m); snprintf(o, 18, "%02x:%02x:%02x:%02x:%02x:%02x", m[0], m[1], m[2], m[3], m[4], m[5]); }

static void on_event(void *a, esp_event_base_t base, int32_t id, void *data) {
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        wifi_event_sta_disconnected_t *d = data;
        bool was = wifi_up();
        xEventGroupClearBits(ev, UP);
        if (d->reason != WIFI_REASON_CONNECTION_FAIL && d->reason != WIFI_REASON_ASSOC_LEAVE) last_reason = d->reason;   // 205 / 8: our own give-up, not the cause
        ESP_LOGW(TAG, "Wi-Fi “%.32s” disconnected — reason %d: %s", (char *)d->ssid, d->reason, reason_text(d->reason));
        if (trying) { xEventGroupSetBits(ev, FAIL); return; }
        if (!was && !ap_on) {                         // never joined: say why on the screen instead of spinning
            char m[160]; snprintf(m, sizeof m, "%s. Reason %d. Trying again...", reason_text(d->reason), d->reason);
            lcd_show(cfg.ssid, NULL, NULL, m);
        }
        if (cfg.ssid[0] && retry && !ap_on) { esp_timer_stop(retry); esp_timer_start_once(retry, 2000000); }   // setup mode: no retries (they move the channel and drop the phone)
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *e = data;
        esp_wifi_set_ps(WIFI_PS_NONE);              // every (re)connect: no power save (modem sleep adds 100+ ms per packet)
        wifi_ps_type_t ps = WIFI_PS_MIN_MODEM; esp_wifi_get_ps(&ps);
        ESP_LOGI(TAG, "Wi-Fi up, IP " IPSTR " · power save %s", IP2STR(&e->ip_info.ip), ps == WIFI_PS_NONE ? "off" : "ON");
        xEventGroupSetBits(ev, UP);
    }
}

static void set_sta(const char *ssid, const char *pass) {
    wifi_config_t wc = { 0 };
    memcpy(wc.sta.ssid, ssid, strnlen(ssid, sizeof wc.sta.ssid));            // all 32 bytes usable (no terminator needed)
    memcpy(wc.sta.password, pass, strnlen(pass, sizeof wc.sta.password));
    wc.sta.threshold.authmode = pass[0] ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;   // WPA2 or better (WPA2/WPA3 mixed too)
    wc.sta.pmf_cfg.capable = true; wc.sta.pmf_cfg.required = false;
    wc.sta.scan_method = WIFI_ALL_CHANNEL_SCAN; wc.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;   // mesh (eero): the strongest node
    wc.sta.failure_retry_cnt = 2;
    esp_wifi_set_config(WIFI_IF_STA, &wc);
}

/// the scan entry for a network (for the log: channel, signal, security)
static const char *auth_name(int a) {
    static const char *n[] = { "open", "WEP", "WPA", "WPA2", "WPA/WPA2", "WPA2-Enterprise", "WPA3", "WPA2/WPA3", "WAPI", "OWE", "WPA3-Ent-192", "WPA3-ExtPSK", "WPA3-ExtPSK-mixed", "DPP", "WPA3-Enterprise", "WPA2/WPA3-Enterprise" };
    return a >= 0 && a < (int)(sizeof n / sizeof *n) ? n[a] : "?";
}
static void log_network(const char *ssid) {
    wifi_scan_config_t sc = { 0 }; uint16_t n = 20; wifi_ap_record_t *ap = calloc(n, sizeof *ap); int found = 0;
    if (ap && esp_wifi_scan_start(&sc, true) == ESP_OK && esp_wifi_scan_get_ap_records(&n, ap) == ESP_OK)
        for (int i = 0; i < n; i++) if (!strncmp((char *)ap[i].ssid, ssid, 32)) {
            found++;
            ESP_LOGI(TAG, "scan: “%s” %02x:%02x:%02x:%02x:%02x:%02x channel %d, %d dBm, %s, cipher %d/%d, 11%s%s%s",
                     ssid, ap[i].bssid[0], ap[i].bssid[1], ap[i].bssid[2], ap[i].bssid[3], ap[i].bssid[4], ap[i].bssid[5], ap[i].primary, ap[i].rssi,
                     auth_name(ap[i].authmode), ap[i].pairwise_cipher, ap[i].group_cipher, ap[i].phy_11b ? "b" : "", ap[i].phy_11g ? "g" : "", ap[i].phy_11n ? "n" : "");
        }
    if (!found) ESP_LOGW(TAG, "scan: “%s” not seen (%d networks around) — 5 GHz only, or out of range?", ssid, n);
    free(ap);
}

/// join a network; saved (and the setup access point closed) only when it worked
bool wifi_try(const char *ssid, const char *pass, int timeout_ms) {
    if (!ssid || !ssid[0]) return false;
    ESP_LOGI(TAG, "trying Wi-Fi “%s” (%d characters)…", ssid, (int)strlen(ssid));
    trying = true; last_reason = 0;
    esp_wifi_disconnect();
    xEventGroupClearBits(ev, UP | FAIL);
    log_network(ssid);
    set_sta(ssid, pass ? pass : "");
    bool ok = false;
    for (int attempt = 1; attempt <= 3 && !ok; attempt++) {            // eero & co. can take 10–15 s to let a new device in
        xEventGroupClearBits(ev, FAIL);
        lcd_show(ssid, NULL, NULL, attempt == 1 ? "Joining..." : "Joining... (try 2 of 3)");
        esp_wifi_connect();
        EventBits_t b = xEventGroupWaitBits(ev, UP | FAIL, pdFALSE, pdFALSE, pdMS_TO_TICKS(timeout_ms));
        ok = b & UP;
        if (!ok) { ESP_LOGW(TAG, "attempt %d of 3 failed — reason %d: %s", attempt, last_reason, reason_text(last_reason)); if (attempt < 3) vTaskDelay(pdMS_TO_TICKS(1500)); }
    }
    trying = false;
    if (ok) {
        strlcpy(cfg.ssid, ssid, sizeof cfg.ssid); strlcpy(cfg.pass, pass ? pass : "", sizeof cfg.pass); cfg_save();
        ESP_LOGI(TAG, "joined “%s” — saved", ssid);
        if (ap_on) { vTaskDelay(pdMS_TO_TICKS(3000)); esp_wifi_set_mode(WIFI_MODE_STA); ap_on = false; ESP_LOGI(TAG, "setup access point closed"); }
    } else {
        ESP_LOGW(TAG, "couldn't join “%s” — reason %d: %s", ssid, last_reason, reason_text(last_reason));
        char m[200]; snprintf(m, sizeof m, "%s (reason %d). Try again from the Install button, or join the Wi-Fi \"Valu Speaker setup\" and open 192.168.4.1", reason_text(last_reason), last_reason);
        lcd_show(ssid, NULL, NULL, m);
        if (ap_on) ap_config();                                                   // setup mode: access point only, back on its channel
        else if (cfg.ssid[0]) { set_sta(cfg.ssid, cfg.pass); esp_wifi_connect(); }   // back to the saved one
    }
    return ok;
}

static void watchdog_task(void *arg) {           // the saved network hasn't worked for 60 s → open the setup access point too
    int down = 0;
    while (1) {
        vTaskDelay(pdMS_TO_TICKS(5000));
        down = wifi_up() ? 0 : down + 5;
        if (down >= 60 && !ap_on) {
            ESP_LOGW(TAG, "no Wi-Fi for 60 s (last reason %d) — opening the setup access point", last_reason);
            setup_ap_start();
            if (last_reason) { char m[220]; snprintf(m, sizeof m, "%s (reason %d). Join the Wi-Fi \"Valu Speaker setup\" and open 192.168.4.1 to fix it", reason_text(last_reason), last_reason);
                lcd_show(cfg.ssid, NULL, NULL, m); }
        }
    }
}

void wifi_start(void) {
    ev = xEventGroupCreate();
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_sta();
    esp_netif_create_default_wifi_ap();
    wifi_init_config_t ic = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&ic));
    esp_wifi_set_storage(WIFI_STORAGE_RAM);          // the network lives in our own NVS (cfg), not twice
    esp_timer_create_args_t ta = { .callback = retry_now, .name = "wifi-retry" }; esp_timer_create(&ta, &retry);
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_start());
    esp_wifi_set_ps(WIFI_PS_NONE);          // no power save: uploads took 0.6-23 s with the default modem sleep (set again on every connect)
    esp_wifi_set_country_code("US", true);
    if (cfg.ssid[0]) { set_sta(cfg.ssid, cfg.pass); esp_wifi_connect(); ESP_LOGI(TAG, "joining “%s”…", cfg.ssid); }
    else { ESP_LOGI(TAG, "no Wi-Fi saved"); setup_ap_start(); }
    if (xTaskCreatePinnedToCore(watchdog_task, "wifiwd", 3072, NULL, 2, NULL, 0) != pdPASS) ESP_LOGE("task", "couldn't start wifiwd (internal RAM %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
}

// ------------------------------------------------------------------ setup access point + page
static httpd_handle_t web;
static wifi_ap_record_t seen[20];               // networks around, scanned once when setup mode starts (a scan while a
static uint16_t seen_n;                         // phone is connected moves the radio off the access point's channel)
static int ap_channel = 6;
static void scan_now(void) {
    wifi_scan_config_t sc = { 0 }; uint16_t n = 20;
    if (esp_wifi_scan_start(&sc, true) == ESP_OK && esp_wifi_scan_get_ap_records(&n, seen) == ESP_OK) seen_n = n; else seen_n = 0;
}
static void ap_config(void) {
    wifi_config_t ac = { 0 };
    strcpy((char *)ac.ap.ssid, "Valu Speaker setup"); ac.ap.ssid_len = strlen("Valu Speaker setup");
    ac.ap.authmode = WIFI_AUTH_OPEN; ac.ap.max_connection = 4; ac.ap.channel = ap_channel; ac.ap.beacon_interval = 100;
    esp_wifi_set_config(WIFI_IF_AP, &ac);
}
// a tiny DNS server: every name is 192.168.4.1, so phones find the setup page ("Sign in to network")
static void dns_task(void *arg) {
    int s = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons(53), .sin_addr.s_addr = htonl(INADDR_ANY) };
    if (s < 0 || bind(s, (struct sockaddr *)&a, sizeof a) < 0) { ESP_LOGE(TAG, "dns: no socket"); vTaskDelete(NULL); }
    uint8_t b[512];
    while (1) {
        struct sockaddr_in from; socklen_t fl = sizeof from;
        int n = recvfrom(s, b, sizeof b - 16, 0, (struct sockaddr *)&from, &fl);
        if (n < 12 || !ap_on) continue;
        int q = 12; while (q < n && b[q]) q += b[q] + 1; q += 5;               // end of the first question
        if (q > n) continue;
        b[2] = 0x81; b[3] = 0x80; b[6] = 0; b[7] = 1; b[8] = b[9] = b[10] = b[11] = 0;   // response, 1 answer
        uint8_t ans[] = { 0xC0, 0x0C, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, 192, 168, 4, 1 };
        memcpy(b + q, ans, sizeof ans);
        sendto(s, b, q + sizeof ans, 0, (struct sockaddr *)&from, fl);
    }
}
static void url_decode(char *s) {
    char *o = s;
    for (; *s; s++) {
        if (*s == '+') *o++ = ' ';
        else if (*s == '%' && s[1] && s[2]) { char h[3] = { s[1], s[2], 0 }; *o++ = (char)strtol(h, NULL, 16); s += 2; }
        else *o++ = *s;
    }
    *o = 0;
}
static void field(const char *body, const char *name, char *out, size_t n) {
    out[0] = 0; size_t k = strlen(name);
    for (const char *p = body; p && *p; p = strchr(p, '&') ? strchr(p, '&') + 1 : NULL) {
        if (!strncmp(p, name, k) && p[k] == '=') { const char *e = strchr(p, '&'); size_t l = e ? (size_t)(e - p - k - 1) : strlen(p + k + 1); if (l >= n) l = n - 1; memcpy(out, p + k + 1, l); out[l] = 0; url_decode(out); return; }
    }
}
static void html_esc(char *o, size_t n, const char *s) {
    size_t j = 0;
    for (; *s && j + 7 < n; s++) { const char *r = *s == '<' ? "&lt;" : *s == '>' ? "&gt;" : *s == '&' ? "&amp;" : *s == '"' ? "&quot;" : NULL; if (r) { strcpy(o + j, r); j += strlen(r); } else o[j++] = *s; }
    o[j] = 0;
}
static const char *PAGE_TOP = "<!doctype html><meta name=viewport content='width=device-width,initial-scale=1'><title>Valu Speaker setup</title>"
    "<style>body{font:16px -apple-system,system-ui,sans-serif;background:#0a0e18;color:#eef;max-width:420px;margin:30px auto;padding:0 18px}"
    "h1{font-size:22px}label{display:block;margin:14px 0 6px;color:#9ab}select,input{width:100%;box-sizing:border-box;font-size:17px;padding:10px;border-radius:10px;border:1px solid #345;background:#121a2b;color:#eef}"
    "button{margin-top:20px;width:100%;padding:12px;font-size:17px;border:0;border-radius:12px;background:#4aa3ff;color:#fff}small{color:#9ab}</style>"
    "<h1>Valu Dash voice speaker</h1>";
static esp_err_t page_get(httpd_req_t *r) {
    httpd_resp_set_type(r, "text/html; charset=utf-8");
    httpd_resp_sendstr_chunk(r, PAGE_TOP);
    httpd_resp_sendstr_chunk(r, "<form method=post action=/save><label>Wi-Fi network</label><select name=s onchange=\"n.value=this.value\"><option value=''>Choose…</option>");
    for (int i = 0; i < seen_n; i++) {
        if (!seen[i].ssid[0]) continue;
        bool dup = false; for (int j = 0; j < i; j++) if (!strcmp((char *)seen[j].ssid, (char *)seen[i].ssid)) dup = true;
        if (dup) continue;
        char e[80], line[220]; html_esc(e, sizeof e, (char *)seen[i].ssid);
        snprintf(line, sizeof line, "<option value=\"%s\"%s>%s (%d dBm)</option>", e, strcmp((char *)seen[i].ssid, cfg.ssid) ? "" : " selected", e, seen[i].rssi);
        httpd_resp_sendstr_chunk(r, line);
    }
    httpd_resp_sendstr_chunk(r, "</select><label>…or type its name</label><input name=n id=n autocapitalize=off autocorrect=off>"
        "<label>Password</label><input name=p type=password><button>Connect</button></form>"
        "<p><small>The speaker joins your network, finds your Valu Dash hub by itself and shows a 6-digit code — type it in Valu Dash → Settings → AI → Voice speakers.</small></p>");
    return httpd_resp_sendstr_chunk(r, NULL);
}
static char pend_ssid[33], pend_pass[65];
static void join_task(void *a) { vTaskDelay(pdMS_TO_TICKS(1500)); wifi_try(pend_ssid, pend_pass, 15000); vTaskDelete(NULL); }
static esp_err_t page_save(httpd_req_t *r) {
    char b[400] = { 0 }; int got = 0, k;
    while (got < (int)sizeof b - 1 && (k = httpd_req_recv(r, b + got, sizeof b - 1 - got)) > 0) got += k;
    char s[100], n[100], p[100]; field(b, "s", s, sizeof s); field(b, "n", n, sizeof n); field(b, "p", p, sizeof p);
    strlcpy(pend_ssid, n[0] ? n : s, sizeof pend_ssid); strlcpy(pend_pass, p, sizeof pend_pass);
    httpd_resp_set_type(r, "text/html; charset=utf-8");
    httpd_resp_sendstr_chunk(r, PAGE_TOP);
    if (!pend_ssid[0]) { httpd_resp_sendstr_chunk(r, "<p>Choose a network first. <a href=/ style=color:#4aa3ff>Back</a></p>"); return httpd_resp_sendstr_chunk(r, NULL); }
    char e[200], line[520]; html_esc(e, sizeof e, pend_ssid);
    snprintf(line, sizeof line, "<p>Joining <b>%s</b>…</p><p><small>If it works, this network goes away and the speaker shows a code on its screen. "
             "If “Valu Speaker setup” is still here in a minute, the password was wrong — connect to it again and retry.</small></p>", e);
    httpd_resp_sendstr_chunk(r, line);
    httpd_resp_sendstr_chunk(r, NULL);
    xTaskCreate(join_task, "join", 4096, NULL, 4, NULL);
    return ESP_OK;
}
static esp_err_t page_any(httpd_req_t *r, httpd_err_code_t e) { return page_get(r); }   // anything else: the page
void setup_ap_start(void) {
    if (ap_on) return;
    ap_on = true;                                   // from here on: no more tries of the saved network until new details arrive
    if (retry) esp_timer_stop(retry);
    esp_wifi_disconnect();
    scan_now();                                     // before any phone is connected
    ap_channel = 6;                                 // the home network's channel if we can see it: joining it later won't move the access point
    for (int i = 0; i < seen_n; i++) if (cfg.ssid[0] && !strcmp((char *)seen[i].ssid, cfg.ssid)) { ap_channel = seen[i].primary; break; }
    esp_wifi_set_mode(WIFI_MODE_APSTA);
    ap_config();
    if (!web) {
        httpd_config_t hc = HTTPD_DEFAULT_CONFIG(); hc.stack_size = 8192; hc.lru_purge_enable = true; hc.uri_match_fn = httpd_uri_match_wildcard;
        if (httpd_start(&web, &hc) == ESP_OK) {
            // POST /save; every GET (/, /hotspot-detect.html, /generate_204, /ncsi.txt, …) is the setup page
            httpd_uri_t p = { .uri = "/save", .method = HTTP_POST, .handler = page_save }, g = { .uri = "/*", .method = HTTP_GET, .handler = page_get };
            httpd_register_uri_handler(web, &p); httpd_register_uri_handler(web, &g);
            httpd_register_err_handler(web, HTTPD_404_NOT_FOUND, page_any);
        }
        if (xTaskCreatePinnedToCore(dns_task, "dns", 3072, NULL, 3, NULL, 0) != pdPASS) ESP_LOGE("task", "couldn't start dns (internal RAM %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    }
    ESP_LOGI(TAG, "setup access point “Valu Speaker setup” open on channel %d — page at http://192.168.4.1 (%d networks seen)", ap_channel, seen_n);
    vs_set_state(ST_SETUP);
    setup_ap_start_screen();
}
void setup_ap_start_screen(void) {
    lcd_show("Set up Wi-Fi", NULL, NULL, "Use the Install button in Valu Dash, or join the Wi-Fi \"Valu Speaker setup\" and open 192.168.4.1");
}

// ------------------------------------------------------------------ Improv Wi-Fi over serial (https://www.improv-wifi.com/serial/)
// The serial port also carries the log, so log lines and Improv packets share one lock and never interleave.
void log_lock(void) { if (logm) xSemaphoreTake(logm, portMAX_DELAY); }
void log_unlock(void) { if (logm) xSemaphoreGive(logm); }
static int locked_vprintf(const char *f, va_list a) { log_lock(); int n = vprintf(f, a); fflush(stdout); log_unlock(); return n; }

enum { IMP_STATE = 1, IMP_ERROR = 2, IMP_RPC = 3, IMP_RESULT = 4 };
enum { ST_AUTHORIZED = 2, ST_PROVISIONING = 3, ST_PROVISIONED = 4 };
static void imp_send(uint8_t type, const uint8_t *d, uint8_t len) {
    uint8_t p[300]; int n = 0;
    memcpy(p, "IMPROV", 6); n = 6; p[n++] = 1; p[n++] = type; p[n++] = len; memcpy(p + n, d, len); n += len;
    uint8_t sum = 0; for (int i = 0; i < n; i++) sum += p[i];
    p[n++] = sum; p[n++] = '\n';
    log_lock(); fflush(stdout); usb_serial_jtag_write_bytes(p, n, pdMS_TO_TICKS(200)); log_unlock();
}
static void imp_state(uint8_t s) { imp_send(IMP_STATE, &s, 1); }
static void imp_error(uint8_t e) { imp_send(IMP_ERROR, &e, 1); }
static void imp_result(uint8_t cmd, const char **strs, int k) {
    uint8_t d[260]; int n = 2;
    for (int i = 0; i < k; i++) { int l = strlen(strs[i]); if (n + 1 + l > 250) break; d[n++] = l; memcpy(d + n, strs[i], l); n += l; }
    d[0] = cmd; d[1] = n - 2; imp_send(IMP_RESULT, d, n);
}
static void imp_url_result(uint8_t cmd) {
    char u[140] = ""; if (cfg.hub[0]) snprintf(u, sizeof u, "%s/#/settings/ai", cfg.hub);
    const char *s[] = { u }; imp_result(cmd, s, u[0] ? 1 : 0);
}
static void imp_rpc(const uint8_t *d, int len) {
    if (len < 2) { imp_error(1); return; }
    uint8_t cmd = d[0], dl = d[1]; const uint8_t *x = d + 2;
    if (dl + 2 > len) { imp_error(1); return; }
    if (cmd == 0x01) {                               // Wi-Fi settings: ssid_len ssid pass_len pass
        char ssid[33] = { 0 }, pass[65] = { 0 };
        int sl = x[0]; if (sl > 32 || 2 + sl > dl) { imp_error(1); return; }
        memcpy(ssid, x + 1, sl); int pl = x[1 + sl]; if (pl > 64 || 2 + sl + pl > dl) { imp_error(1); return; } memcpy(pass, x + 2 + sl, pl);
        imp_state(ST_PROVISIONING);
        if (wifi_try(ssid, pass, 15000)) { imp_state(ST_PROVISIONED); imp_url_result(0x01); }
        else { imp_error(3); imp_state(ST_AUTHORIZED); }
    } else if (cmd == 0x02) {                        // current state
        if (wifi_up()) { imp_state(ST_PROVISIONED); imp_url_result(0x02); } else imp_state(ST_AUTHORIZED);
    } else if (cmd == 0x03) {                        // device info: firmware, version, chip, name
        const char *s[] = { "Valu Dash voice speaker", VS_FW_VERSION, "ESP32-S3", "Valu Speaker" };
        imp_result(0x03, s, 4);
    } else if (cmd == 0x04) {                        // networks: one result each, then an empty one
        if (!ap_on) scan_now();                    // setup mode: the list from when it started (a scan would drop the phone)
        for (int i = 0; i < seen_n; i++) {
            if (!seen[i].ssid[0]) continue;
            bool dup = false; for (int j = 0; j < i; j++) if (!strcmp((char *)seen[j].ssid, (char *)seen[i].ssid)) dup = true;
            if (dup) continue;
            char rssi[8]; snprintf(rssi, sizeof rssi, "%d", seen[i].rssi);
            const char *st[] = { (char *)seen[i].ssid, rssi, seen[i].authmode == WIFI_AUTH_OPEN ? "NO" : "YES" };
            imp_result(0x04, st, 3);
        }
        imp_result(0x04, NULL, 0);
    } else imp_error(2);
}
// plain-text commands on the same port (for setting up by hand over USB):
//   VS hub http://192.168.1.20:47823   — use this hub (when discovery can't cross to its network)
//   VS forget                         — forget Wi-Fi, hub and pairing
//   VS key 1|2|3                      — tests: a press of K1 (volume up) / K2 (microphone) / K3 (volume down)
static void text_command(const char *l) {
    if (!strncmp(l, "VS hub ", 7)) { strlcpy(cfg.hub, l + 7, sizeof cfg.hub); cfg_save(); ESP_LOGI(TAG, "hub set by hand: %s", cfg.hub); }
    else if (!strncmp(l, "VS settings ", 12)) { extern void hub_take_settings_json(const char *); hub_take_settings_json(l + 12); }
    else if (!strcmp(l, "VS listen")) voice_listen();
    else if (!strncmp(l, "VS waketest ", 12)) { extern void voice_waketest(const char *); voice_waketest(l + 12); }
    else if (!strcmp(l, "VS dump")) voice_dump();
    else if (!strncmp(l, "VS dsp ", 7)) { extern void voice_dsp(int); voice_dsp(atoi(l + 7)); }
    else if (!strncmp(l, "VS dl ", 6)) { extern void hub_dl(const char *); hub_dl(l + 6); }
    else if (!strncmp(l, "VS speed ", 9)) { extern void hub_speed(const char *); hub_speed(l + 9); }
    else if (!strcmp(l, "VS rawturn")) { extern void voice_raw_turn(void); voice_raw_turn(); }
    else if (!strcmp(l, "VS rawdump")) { extern void voice_raw_dump(void); voice_raw_dump(); }
    else if (!strcmp(l, "VS raw")) voice_raw();
    else if (!strcmp(l, "VS raw tone")) { extern void voice_raw_tone(void); xTaskCreatePinnedToCoreWithCaps((TaskFunction_t)voice_raw_tone_task, "tone", 4096, NULL, 3, NULL, 1, MALLOC_CAP_SPIRAM); voice_raw(); }
    else if (!strncmp(l, "VS key ", 7)) { extern volatile uint8_t vs_key_fake; int n = atoi(l + 7); if (n >= 1 && n <= 3) vs_key_fake = 1 << (n - 1); }   // tests: press K1 / K2 / K3
    else if (!strcmp(l, "VS forget")) { cfg_forget_all(); ESP_LOGW(TAG, "forgot everything — restarting"); vTaskDelay(pdMS_TO_TICKS(300)); esp_restart(); }
}
static void improv_task(void *arg) {
    uint8_t buf[300]; int n = 0;
    char line[300]; int ln = 0;
    while (1) {
        uint8_t c;
        if (usb_serial_jtag_read_bytes(&c, 1, portMAX_DELAY) != 1) continue;
        if (n == 0 && c != 'I') {                     // not an Improv packet: a text line?
            if (c == '\n' || c == '\r') { line[ln] = 0; if (ln) text_command(line); ln = 0; }
            else if (ln < (int)sizeof line - 1) line[ln++] = c;
            continue;
        }
        if (n < 6) { if (c == (uint8_t)"IMPROV"[n]) buf[n++] = c; else n = c == 'I' ? (buf[0] = c, 1) : 0; continue; }
        buf[n++] = c;
        if (n >= 9) {
            int len = buf[8];
            if (n == 9 + len + 1) {
                uint8_t sum = 0; for (int i = 0; i < n - 1; i++) sum += buf[i];
                if (sum != buf[n - 1] || buf[6] != 1) imp_error(1);
                else if (buf[7] == IMP_RPC) imp_rpc(buf + 9, len);
                n = 0;
            } else if (n >= (int)sizeof buf) n = 0;
        }
    }
}
void improv_start(void) {
    logm = xSemaphoreCreateMutex();
    usb_serial_jtag_driver_config_t uc = { .rx_buffer_size = 1024, .tx_buffer_size = 1024 };
    if (usb_serial_jtag_driver_install(&uc) != ESP_OK) return;
    usb_serial_jtag_vfs_use_driver();
    esp_log_set_vprintf(locked_vprintf);
    if (xTaskCreatePinnedToCore(improv_task, "improv", 6144, NULL, 5, NULL, 0) != pdPASS) ESP_LOGE("task", "couldn't start improv (internal RAM %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
}
