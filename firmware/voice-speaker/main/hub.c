#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/queue.h"
// The hub: find it on the network, pair with a 6-digit code, then the speaker API (server/server.js /api/sat/*):
// Authorization: Bearer <key>, x-fw: <version>. Everything the speaker learns is kept in NVS (cfg.c).
#include <string.h>
#include <math.h>
#include <stdlib.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_http_client.h"
#include "esp_heap_caps.h"
#include "esp_ota_ops.h"
#include "esp_random.h"
#include "esp_system.h"
#include "lwip/sockets.h"
#include "cJSON.h"
#include "esp_wifi.h"
#include "esp_timer.h"
#include "esp_crt_bundle.h"
#include "app.h"

static const char *TAG = "hub";

// ------------------------------------------------------------------ HTTP
static esp_http_client_handle_t client(const char *path, esp_http_client_method_t m, int timeout_ms, bool auth) {
    char url[320];
    snprintf(url, sizeof url, "%s%s%s", cfg.hub, path[0] == '/' ? "" : "/", path);
    esp_http_client_config_t c = { .url = url, .method = m, .timeout_ms = timeout_ms, .buffer_size = 4096, .buffer_size_tx = 2048, .keep_alive_enable = false,
                                   .crt_bundle_attach = esp_crt_bundle_attach };     // https fallback address
    esp_http_client_handle_t h = esp_http_client_init(&c);
    if (auth) { char b[120]; snprintf(b, sizeof b, "Bearer %s", cfg.key); esp_http_client_set_header(h, "Authorization", b); }
    esp_http_client_set_header(h, "x-fw", VS_FW_VERSION);
    static char wakes[200]; if (!wakes[0]) voice_wakes(wakes, sizeof wakes);
    if (wakes[0]) esp_http_client_set_header(h, "x-wakes", wakes);
    char v[8]; snprintf(v, sizeof v, "%d", vset.volume);
    esp_http_client_set_header(h, "x-volume", v);                 // the speaker's own buttons change these
    esp_http_client_set_header(h, "x-muted", vs_muted ? "1" : "0");
    return h;
}
static int rd(esp_http_client_handle_t h, uint8_t *b, int n) { int got = 0, r; while (got < n && (r = esp_http_client_read(h, (char *)b + got, n - got)) > 0) got += r; return got; }
/// a small JSON request: status code, parsed body (or NULL)
static int call(const char *path, esp_http_client_method_t m, bool auth, cJSON **out, int timeout_ms) {
    if (out) *out = NULL;
    esp_http_client_handle_t h = client(path, m, timeout_ms, auth);
    if (esp_http_client_open(h, 0) != ESP_OK) { esp_http_client_cleanup(h); return -1; }
    esp_http_client_fetch_headers(h);
    int st = esp_http_client_get_status_code(h);
    char *b = heap_caps_malloc(4097, MALLOC_CAP_SPIRAM); int n = b ? rd(h, (uint8_t *)b, 4096) : 0;
    if (b) { b[n] = 0; if (out) *out = cJSON_Parse(b); free(b); }
    esp_http_client_cleanup(h);
    return st;
}
static void copy(char *dst, size_t n, cJSON *j) { dst[0] = 0; if (cJSON_IsString(j) && j->valuestring) strlcpy(dst, j->valuestring, n); else if (cJSON_IsNumber(j)) snprintf(dst, n, "%g", j->valuedouble); }

// ------------------------------------------------------------------ find the hub: UDP broadcast "VALU-SPEAKER?" → 47899
static bool discover_once(char *hub, size_t n, int wait_ms) {
    int s = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP); if (s < 0) return false;
    int yes = 1; setsockopt(s, SOL_SOCKET, SO_BROADCAST, &yes, sizeof yes);
    struct timeval tv = { .tv_sec = wait_ms / 1000, .tv_usec = (wait_ms % 1000) * 1000 }; setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    struct sockaddr_in to = { .sin_family = AF_INET, .sin_port = htons(47899), .sin_addr.s_addr = htonl(INADDR_BROADCAST) };
    sendto(s, "VALU-SPEAKER?", 13, 0, (struct sockaddr *)&to, sizeof to);
    bool ok = false; char buf[300]; struct sockaddr_in from; socklen_t fl = sizeof from;
    int r = recvfrom(s, buf, sizeof buf - 1, 0, (struct sockaddr *)&from, &fl);
    if (r > 0) {
        buf[r] = 0; cJSON *j = cJSON_Parse(buf);
        cJSON *port = j ? cJSON_GetObjectItem(j, "port") : NULL, *valu = j ? cJSON_GetObjectItem(j, "valu") : NULL, *name = j ? cJSON_GetObjectItem(j, "name") : NULL;
        if (valu && cJSON_IsNumber(port)) {
            char ip[16]; inet_ntoa_r(from.sin_addr, ip, sizeof ip);
            snprintf(hub, n, "http://%s:%d", ip, port->valueint); ok = true;
            ESP_LOGI(TAG, "found the hub “%s” at %s", cJSON_IsString(name) ? name->valuestring : "?", hub);
        }
        cJSON_Delete(j);
    }
    close(s);
    return ok;
}
void hub_find(void) {
    char found[96];
    for (int i = 0; ; i++) {
        if (discover_once(found, sizeof found, 1500)) {
            if (strcmp(found, cfg.hub)) { strlcpy(cfg.hub, found, sizeof cfg.hub); cfg_save(); }
            return;
        }
        if (cfg.hub[0] && i >= 2) { ESP_LOGI(TAG, "no answer to the search — using the saved hub %s", cfg.hub); return; }   // the hub may be busy: try the one we know
        if (i == 2) { vs_set_state(ST_FINDHUB); lcd_show("Finding Valu Dash", NULL, NULL, "Looking for your hub on this network..."); }
        if (i == 12 && CONFIG_VS_FALLBACK_HUB[0]) {      // ~30 s without an answer (another subnet, broadcasts blocked): the hub's address on the internet
            ESP_LOGW(TAG, "no answer to the search for 30 s — trying %s", CONFIG_VS_FALLBACK_HUB);
            strlcpy(cfg.hub, CONFIG_VS_FALLBACK_HUB, sizeof cfg.hub);
            if (call("/api/health", HTTP_METHOD_GET, false, NULL, 8000) == 200) { ESP_LOGI(TAG, "using %s", cfg.hub); return; }
            cfg.hub[0] = 0;
        }
        ESP_LOGI(TAG, "search %d: no answer from a hub yet", i + 1);
        vTaskDelay(pdMS_TO_TICKS(2000));
    }
}

// ------------------------------------------------------------------ pairing: a 6-digit code, typed in Settings → AI → Voice speakers
// The hub's "Find speakers" button broadcasts {"valu":1,"port":…} to 47898: a speaker that isn't paired yet says hello to that
// sender straight away (it may also be a different hub than the one discovery found).
static int find_sock = -1;
static bool find_heard(int wait_ms) {
    if (find_sock < 0) {
        find_sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
        int yes = 1; setsockopt(find_sock, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof yes);
        struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons(47898), .sin_addr.s_addr = htonl(INADDR_ANY) };
        if (bind(find_sock, (struct sockaddr *)&a, sizeof a) < 0) { close(find_sock); find_sock = -1; vTaskDelay(pdMS_TO_TICKS(wait_ms)); return false; }
    }
    struct timeval tv = { .tv_sec = wait_ms / 1000, .tv_usec = (wait_ms % 1000) * 1000 }; setsockopt(find_sock, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    char buf[300]; struct sockaddr_in from; socklen_t fl = sizeof from;
    int r = recvfrom(find_sock, buf, sizeof buf - 1, 0, (struct sockaddr *)&from, &fl);
    if (r <= 0) return false;
    buf[r] = 0; cJSON *j = cJSON_Parse(buf); bool ok = false;
    cJSON *port = j ? cJSON_GetObjectItem(j, "port") : NULL;
    if (j && cJSON_GetObjectItem(j, "valu") && cJSON_IsNumber(port)) {
        char ip[16]; inet_ntoa_r(from.sin_addr, ip, sizeof ip);
        snprintf(cfg.hub, sizeof cfg.hub, "http://%s:%d", ip, port->valueint); cfg_save(); ok = true;
        ESP_LOGI(TAG, "“Find speakers” from %s — saying hello now", cfg.hub);
    }
    cJSON_Delete(j);
    return ok;
}

void hub_pair(void) {
    if (cfg.key[0]) return;
    char mac[18], q[96], shown[10];
    if (strlen(cfg.code) != 6) { snprintf(cfg.code, sizeof cfg.code, "%06lu", (unsigned long)(esp_random() % 1000000)); cfg_save(); }   // same code after a restart
    wifi_mac(mac);
    snprintf(q, sizeof q, "mac=%s&code=%s", mac, cfg.code);
    snprintf(shown, sizeof shown, "%.3s %.3s", cfg.code, cfg.code + 3);
    vs_set_state(ST_PAIRING);
    lcd_code(shown, "Type this code in Valu Dash: Settings > AI > Voice speakers");
    ESP_LOGI(TAG, "pairing code %s (mac %s)", shown, mac);
    bool spoken = false; int since_hello = 1000;
    while (!cfg.key[0]) {
        char path[160]; cJSON *j = NULL; int st;
        if (since_hello >= 60) {        // say hello (again: the hub forgets a waiting speaker after 15 minutes, or after a restart)
            snprintf(path, sizeof path, "/api/sat/pair/hello?%s", q);
            st = call(path, HTTP_METHOD_POST, false, &j, 8000); cJSON_Delete(j); j = NULL;
            ESP_LOGI(TAG, "pair hello %s → %d", cfg.hub, st);
            if (st == 403) lcd_code(shown, "The hub only pairs speakers on its home network");
            if (st < 0) { hub_find(); vs_set_state(ST_PAIRING); lcd_code(shown, "Type this code in Valu Dash: Settings > AI > Voice speakers"); }
            since_hello = st == 200 ? 0 : 57;
            if (st == 200 && !spoken) { spoken = true; say_code(cfg.code); }
        }
        if (find_heard(3000)) { since_hello = 1000; continue; }     // "Find speakers" pressed: hello right away
        since_hello += 3;
        snprintf(path, sizeof path, "/api/sat/pair/poll?%s", q);
        st = call(path, HTTP_METHOD_GET, false, &j, 8000);
        cJSON *k = j ? cJSON_GetObjectItem(j, "key") : NULL;
        if (st == 200 && cJSON_IsString(k) && k->valuestring[0]) { strlcpy(cfg.key, k->valuestring, sizeof cfg.key); cfg.code[0] = 0; cfg_save(); ESP_LOGI(TAG, "paired — key saved"); }
        else if (st == 404) since_hello = 1000;                 // "say hello first"
        cJSON_Delete(j);
    }
    if (find_sock >= 0) { close(find_sock); find_sock = -1; }
    lcd_show("Paired", NULL, NULL, "Say the wake word or hold the BOOT button and talk");
}

// ------------------------------------------------------------------ hello every 30 s (settings) · firmware every 6 h
static void forget_key(void) {
    ESP_LOGW(TAG, "the hub doesn't know this speaker any more — pairing again");
    cfg.key[0] = 0; cfg_save();
    esp_restart();
}
static int ver_cmp(const char *a, const char *b) {
    int x[3] = { 0 }, y[3] = { 0 }; sscanf(a, "%d.%d.%d", &x[0], &x[1], &x[2]); sscanf(b, "%d.%d.%d", &y[0], &y[1], &y[2]);
    for (int i = 0; i < 3; i++) if (x[i] != y[i]) return x[i] < y[i] ? -1 : 1;
    return 0;
}
static bool ota_from(const char *url) {
    const esp_partition_t *part = esp_ota_get_next_update_partition(NULL);
    if (!part) return false;
    esp_http_client_handle_t h = client(url, HTTP_METHOD_GET, 30000, true);
    if (esp_http_client_open(h, 0) != ESP_OK) { esp_http_client_cleanup(h); return false; }
    int64_t total = esp_http_client_fetch_headers(h);
    if (esp_http_client_get_status_code(h) != 200) { esp_http_client_cleanup(h); return false; }
    esp_ota_handle_t ota; if (esp_ota_begin(part, OTA_WITH_SEQUENTIAL_WRITES, &ota) != ESP_OK) { esp_http_client_cleanup(h); return false; }
    uint8_t *b = malloc(4096); int got, done = 0, last = -1; bool ok = b != NULL;
    while (ok && (got = esp_http_client_read(h, (char *)b, 4096)) > 0) {
        if (esp_ota_write(ota, b, got) != ESP_OK) ok = false;
        done += got;
        int pct = total > 0 ? (int)(done * 100 / total) : 0;
        if (pct / 10 != last) { last = pct / 10; char t[24]; snprintf(t, sizeof t, "%d%%", pct); lcd_show("Updating", t, NULL, "Don't unplug the speaker"); ESP_LOGI(TAG, "update %d%%", pct); }
    }
    free(b);
    esp_http_client_cleanup(h);
    if (!ok || done < 100000 || esp_ota_end(ota) != ESP_OK) { ESP_LOGE(TAG, "update failed (%d bytes)", done); return false; }
    return esp_ota_set_boot_partition(part) == ESP_OK;
}
static void check_firmware(void) {
    cJSON *j = NULL; int st = call("/api/sat/firmware", HTTP_METHOD_GET, true, &j, 10000);
    char v[24] = "", url[200] = "";
    if (j) { copy(v, sizeof v, cJSON_GetObjectItem(j, "version")); copy(url, sizeof url, cJSON_GetObjectItem(j, "url")); cJSON_Delete(j); }
    ESP_LOGI(TAG, "firmware check → %d: hub has %s, this is %s", st, v[0] ? v : "none", VS_FW_VERSION);
    if (st == 401) { ESP_LOGW(TAG, "firmware check → 401 — the key is checked again by hello"); hub_hello_now(); }
    if (st != 200 || !v[0] || !url[0] || ver_cmp(v, VS_FW_VERSION) <= 0) return;
    while (vs_state != ST_IDLE) vTaskDelay(pdMS_TO_TICKS(1000));           // never in the middle of a conversation
    vs_set_state(ST_UPDATING);
    ESP_LOGI(TAG, "updating to %s from %s", v, url);
    if (ota_from(url)) { ESP_LOGI(TAG, "updated — restarting"); lcd_show("Updated", v, NULL, "Restarting..."); vTaskDelay(pdMS_TO_TICKS(800)); esp_restart(); }
    vs_set_state(ST_ERROR); lcd_show("Update failed", NULL, NULL, "Trying again later"); vTaskDelay(pdMS_TO_TICKS(3000)); vs_set_state(ST_IDLE);
}
/// the hub's settings for this speaker (hello reply): apply what changed, keep them for the next start
void hub_take_settings_json(const char *json);
/// USB test hook "VS speed <url>": POST 256 KB and time it (upload throughput without the hub)
void hub_speed(const char *url) {
    const int N = 256 * 1024; char *b = heap_caps_calloc(1, 8192, MALLOC_CAP_SPIRAM); if (!b) return;
    esp_http_client_config_t c = { .url = url, .method = HTTP_METHOD_POST, .timeout_ms = 20000 };
    esp_http_client_handle_t h = esp_http_client_init(&c);
    int64_t t0 = esp_timer_get_time();
    if (esp_http_client_open(h, N) == ESP_OK) { int s = 0; while (s < N) { int w = esp_http_client_write(h, b, 8192); if (w <= 0) break; s += w; }
        int64_t t1 = esp_timer_get_time(); esp_http_client_fetch_headers(h);
        wifi_ap_record_t ap = { 0 }; esp_wifi_sta_get_ap_info(&ap);
        ESP_LOGI(TAG, "speed: %d KB in %d ms = %d KB/s (status %d, RSSI %d)", s / 1024, (int)((t1 - t0) / 1000), (int)(s / 1024 * 1000000LL / (t1 - t0 + 1)), esp_http_client_get_status_code(h), ap.rssi); }
    else ESP_LOGW(TAG, "speed: can't connect");
    esp_http_client_cleanup(h); free(b);
}
// "VS dl URL": download speed (time to first byte, KB/s, the longest wait between two reads)
void hub_dl(const char *url) {
    uint8_t *b = heap_caps_malloc(4096, MALLOC_CAP_SPIRAM); if (!b) return;
    esp_http_client_config_t c = { .url = url, .timeout_ms = 20000, .buffer_size = 4096 };
    esp_http_client_handle_t h = esp_http_client_init(&c);
    int64_t t0 = esp_timer_get_time(), t1 = 0, last = 0, gap = 0; int tot = 0;
    if (esp_http_client_open(h, 0) == ESP_OK) { esp_http_client_fetch_headers(h); int r;
        while ((r = esp_http_client_read(h, (char *)b, 4096)) > 0) { int64_t n = esp_timer_get_time(); if (!t1) t1 = n; else if (n - last > gap) gap = n - last; last = n; tot += r; }
        int64_t t2 = esp_timer_get_time(); wifi_ap_record_t ap = { 0 }; esp_wifi_sta_get_ap_info(&ap);
        ESP_LOGI(TAG, "dl: %d KB · first byte %d ms · %d KB/s · longest gap %d ms (status %d, RSSI %d)", tot / 1024, (int)((t1 - t0) / 1000), (int)(tot / 1024 * 1000000LL / (t2 - t1 + 1)), (int)(gap / 1000), esp_http_client_get_status_code(h), ap.rssi); }
    else ESP_LOGW(TAG, "dl: can't connect");
    esp_http_client_cleanup(h); free(b);
}
static void take_settings(cJSON *st) {
    if (!cJSON_IsObject(st)) return;
    vs_settings_t v = vset; cJSON *x;
    x = cJSON_GetObjectItem(st, "wake"); if (cJSON_IsString(x)) strlcpy(v.wake, x->valuestring, sizeof v.wake); else if (cJSON_IsNull(x)) v.wake[0] = 0;
    // volume: the buttons change it here, the page changes it on the hub — the hub's value wins only when it changed there
    static int hub_vol = -1;
    x = cJSON_GetObjectItem(st, "volume");
    if (cJSON_IsNumber(x)) { int hv = x->valueint < 0 ? 0 : x->valueint > 100 ? 100 : x->valueint; extern volatile bool vs_vol_pressed; extern volatile int64_t vs_vol_at;
        if (esp_timer_get_time() - vs_vol_at > 3000000LL && hv != hub_vol) { if (hub_vol >= 0 || (hv != v.volume && !vs_vol_pressed)) v.volume = hv; hub_vol = hv; } }   // 0.5.2: a press wins — answers within 3 s of one may still carry the old value   // 0.5.2: a K1 / K3 press before the hub's first answer isn't undone by it
    x = cJSON_GetObjectItem(st, "sense"); if (cJSON_IsNumber(x)) v.sense = x->valueint < 1 ? 1 : x->valueint > 3 ? 3 : x->valueint;
    x = cJSON_GetObjectItem(st, "led"); if (cJSON_IsNumber(x)) v.led = x->valueint < 0 ? 0 : x->valueint > 100 ? 100 : x->valueint;
    x = cJSON_GetObjectItem(st, "screen"); if (cJSON_IsString(x) && (!strcmp(x->valuestring, "on") || !strcmp(x->valuestring, "dim") || !strcmp(x->valuestring, "off"))) strlcpy(v.screen, x->valuestring, sizeof v.screen);
    x = cJSON_GetObjectItem(st, "speak"); if (cJSON_IsBool(x)) v.speak = cJSON_IsTrue(x);
    x = cJSON_GetObjectItem(st, "chime"); if (cJSON_IsBool(x)) v.chime = cJSON_IsTrue(x);
    if (!memcmp(&v, &vset, sizeof v)) return;
    ESP_LOGI(TAG, "settings: wake %s · volume %d · sensitivity %d · LEDs %d · screen %s · speak %s · chime %s",
             v.wake[0] ? v.wake : "(first)", v.volume, v.sense, v.led, v.screen, v.speak ? "yes" : "no", v.chime ? "yes" : "no");
    vset = v; settings_save();
    voice_apply(); lcd_backlight_apply();       // LEDs read vset on every frame
}
/// USB test hook (VS settings {...}): the same path as the hello reply's "settings"
void hub_take_settings_json(const char *json) { cJSON *j = cJSON_Parse(json); if (!j) { ESP_LOGW(TAG, "settings: not JSON"); return; } take_settings(j); cJSON_Delete(j); }
// optional parts of the hello reply (sent by newer hubs): "weather": {temp, hi, lo, text}, "utcOffset": minutes east of UTC
static void num_or_str(char *d, size_t n, cJSON *x, const char *suffix) {
    if (cJSON_IsNumber(x)) snprintf(d, n, "%d%s", (int)lround(x->valuedouble), suffix);
    else if (cJSON_IsString(x)) snprintf(d, n, "%s%s", x->valuestring, strchr(x->valuestring, '\xc2') ? "" : suffix);
    else d[0] = 0;
}
static void take_play(cJSON *j);
static void take_extras(cJSON *j) {
    cJSON *w = cJSON_GetObjectItem(j, "weather");
    if (cJSON_IsObject(w)) {
        char hi[12], lo[12];
        num_or_str(vs_wx.temp, sizeof vs_wx.temp, cJSON_GetObjectItem(w, "temp"), "\xc2\xb0");
        copy(vs_wx.text, sizeof vs_wx.text, cJSON_GetObjectItem(w, "text"));
        num_or_str(hi, sizeof hi, cJSON_GetObjectItem(w, "hi"), ""); num_or_str(lo, sizeof lo, cJSON_GetObjectItem(w, "lo"), "");
        if (hi[0] && lo[0]) snprintf(vs_wx.hilo, sizeof vs_wx.hilo, "High %s / Low %s", hi, lo); else vs_wx.hilo[0] = 0;
        vs_wx.have = vs_wx.temp[0] != 0;
    } else vs_wx.have = false;
    cJSON *o = cJSON_GetObjectItem(j, "utcOffset");
    if (cJSON_IsNumber(o)) { vs_utc_off = o->valueint; vs_utc_known = true; }
}
static void hub_task(void *arg) {
    int64_t next_fw = 60, fails = 0; int k401 = 0; bool first = true;
    for (int64_t t = 0; ; t += 30) {
        if (wifi_up()) {
            cJSON *j = NULL; int st = call("/api/sat/hello", HTTP_METHOD_GET, true, &j, 8000);
            if (st == 200) {
                char name[48] = "", room[48] = "", home[48] = "";
                copy(name, sizeof name, cJSON_GetObjectItem(j, "name")); copy(room, sizeof room, cJSON_GetObjectItem(j, "room")); copy(home, sizeof home, cJSON_GetObjectItem(j, "home"));
                if (first) ESP_LOGI(TAG, "hello → 200: %s · room %s · %s", name, room[0] ? room : "-", home);
                take_settings(cJSON_GetObjectItem(j, "settings"));
                strlcpy(vs_room, room[0] ? room : name, sizeof vs_room);
                take_extras(j);
                take_play(j);
                if (first) { lcd_idle(); esp_ota_mark_app_valid_cancel_rollback(); first = false; }
                fails = 0; k401 = 0;
            } else {
                ESP_LOGW(TAG, "hello → %d", st);
                // pair again only when the hub refuses the key three hellos in a row (≈1 min): a hub that is restarting or
                // briefly unsure (seen 2026-12-08) must not cost a re-pairing — the code has to be typed on the hub
                if (st == 401) { if (++k401 >= 3) forget_key(); else { cJSON_Delete(j); ESP_LOGW(TAG, "hello → 401 (%d of 3) — keeping the key for now", k401); vTaskDelay(pdMS_TO_TICKS(20000)); continue; } }
                if (st < 0 && ++fails >= 3) { hub_find(); fails = 0; }       // the hub moved (new address / port)
            }
            cJSON_Delete(j);
            if (t >= next_fw) { check_firmware(); next_fw = t + 6 * 3600; }
        }
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(30000));     // every 30 s, or right away after a button changed something
    }
}
// ------------------------------------------------------------------ messages the hub pushes (Talk to Dash → speaker, broadcasts)
// GET /api/sat/wait is held open by the hub up to 25 s and answers {} or {play:[{clip, text}]}; hello can carry "play" too.
// Each item: the text on the screen, /api/sat/clip?id=<clip> played — queued while a conversation is on.
typedef struct { char clip[48]; char text[240]; int64_t t; } push_t;
static QueueHandle_t pushq;
static void take_play(cJSON *j) {
    cJSON *p = cJSON_GetObjectItem(j, "play"), *it;
    if (!cJSON_IsArray(p) || !pushq) return;
    cJSON_ArrayForEach(it, p) {
        push_t x = { 0 }; copy(x.clip, sizeof x.clip, cJSON_GetObjectItem(it, "clip")); copy(x.text, sizeof x.text, cJSON_GetObjectItem(it, "text")); x.t = esp_timer_get_time();
        if (!x.clip[0] && !x.text[0]) continue;
        if (xQueueSend(pushq, &x, 0) != pdTRUE) ESP_LOGW(TAG, "message dropped (5 waiting already)");
        else ESP_LOGI(TAG, "message from the hub: “%s”%s", x.text, x.clip[0] ? "" : " (no audio)");
    }
}
static void wait_task(void *arg) {
    bool told = false;
    while (1) {
        if (!wifi_up() || !cfg.key[0] || !cfg.hub[0] || vs_state == ST_PAIRING || vs_state == ST_UPDATING) { vTaskDelay(pdMS_TO_TICKS(3000)); continue; }
        cJSON *j = NULL; int64_t t0 = esp_timer_get_time();
        int st = call("/api/sat/wait", HTTP_METHOD_GET, true, &j, 32000);
        if (st == 200) { if (j) take_play(j); told = false; }
        else if (st == 404) { if (!told) ESP_LOGW(TAG, "this hub can't push messages yet (no /api/sat/wait) — asking again in a minute"); told = true; vTaskDelay(pdMS_TO_TICKS(60000)); }
        else { ESP_LOGW(TAG, "wait → %d after %d ms", st, (int)((esp_timer_get_time() - t0) / 1000)); vTaskDelay(pdMS_TO_TICKS(st == 401 ? 30000 : 3000)); }
        cJSON_Delete(j);
    }
}
static void push_task(void *arg) {
    push_t x;
    while (1) {
        if (xQueueReceive(pushq, &x, portMAX_DELAY) != pdTRUE) continue;
        int64_t got = esp_timer_get_time();
        while (!vs_claim_push()) vTaskDelay(pdMS_TO_TICKS(200));    // not while listening, thinking or answering
        int64_t go = esp_timer_get_time();
        vs_set_state(ST_SPEAKING); lcd_show("Message", NULL, NULL, x.text);
        bool ok = true;
        if (x.clip[0]) {
            char path[96]; snprintf(path, sizeof path, "/api/sat/clip?id=%s", x.clip);
            memset(vs_t, 0, sizeof vs_t); vs_t[T_REPLY] = go;
            ok = hub_play(path);
            #define PM(a, b) (vs_t[b] && vs_t[a] ? (int)((vs_t[b] - vs_t[a]) / 1000) : -1)
            ESP_LOGI(TAG, "message timing: waited for a conversation %d ms · first audio byte +%d ms · playback starts +%d ms · download done +%d ms · plays %d ms · arrived → sound %d ms",
                     (int)((go - got) / 1000), PM(T_REPLY, T_AUDIO), PM(T_AUDIO, T_SOUND), PM(T_AUDIO, T_DLDONE), PM(T_SOUND, T_PLAYEND), vs_t[T_SOUND] ? (int)((vs_t[T_SOUND] - x.t) / 1000) : -1);
            if (!ok) ESP_LOGW(TAG, "couldn't play the message (clip %s)", x.clip);
        } else vTaskDelay(pdMS_TO_TICKS(3000));
        vs_set_state(ST_IDLE); vs_release_push(); lcd_idle_after(5000);
    }
}
static TaskHandle_t hub_h;
void hub_hello_now(void) { if (hub_h) xTaskNotifyGive(hub_h); }
void hub_tasks_start(void) {
    pushq = xQueueCreateWithCaps(5, sizeof(push_t), MALLOC_CAP_SPIRAM);
    if (xTaskCreatePinnedToCoreWithCaps(wait_task, "wait", 6144, NULL, 3, NULL, 0, MALLOC_CAP_SPIRAM) != pdPASS) ESP_LOGE("task", "couldn't start wait");
    if (xTaskCreatePinnedToCoreWithCaps(push_task, "push", 6144, NULL, 4, NULL, 1, MALLOC_CAP_SPIRAM) != pdPASS) ESP_LOGE("task", "couldn't start push");
 if (xTaskCreatePinnedToCore(hub_task, "hub", 8192, NULL, 4, &hub_h, 0) != pdPASS) ESP_LOGE("task", "couldn't start hub (internal RAM %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL)); }

// ------------------------------------------------------------------ a conversation turn
// the hub's answer to a turn (after the whole body was sent)
static bool turn_reply(esp_http_client_handle_t h, vs_turn_t *out, size_t sent) {
    esp_http_client_fetch_headers(h);
    out->status = esp_http_client_get_status_code(h);
    char *b = heap_caps_malloc(16385, MALLOC_CAP_SPIRAM); int n = b ? rd(h, (uint8_t *)b, 16384) : 0; if (b) b[n] = 0;
    vs_t[T_REPLY] = esp_timer_get_time();
    esp_http_client_cleanup(h);
    ESP_LOGI(TAG, "turn → %d (%u bytes sent) %s", out->status, (unsigned)sent, b ? b : "");
    if (out->status == 401) { free(b); b = NULL; ESP_LOGW(TAG, "turn → 401 — the key is checked again by hello"); hub_hello_now(); }
    if (out->status != 200 || !b) { free(b); return false; }
    cJSON *j = cJSON_Parse(b); free(b);
    if (!j) return false;
    copy(out->heard, sizeof out->heard, cJSON_GetObjectItem(j, "heard"));
    copy(out->reply, sizeof out->reply, cJSON_GetObjectItem(j, "reply"));
    copy(out->audio, sizeof out->audio, cJSON_GetObjectItem(j, "audio"));
    cJSON *d = cJSON_GetObjectItem(j, "display");
    if (cJSON_IsObject(d)) {
        copy(out->tile, sizeof out->tile, cJSON_GetObjectItem(d, "tile")); copy(out->title, sizeof out->title, cJSON_GetObjectItem(d, "title"));
        copy(out->value, sizeof out->value, cJSON_GetObjectItem(d, "value")); copy(out->sub, sizeof out->sub, cJSON_GetObjectItem(d, "sub"));
    }
    cJSON_Delete(j);
    return true;
}
bool hub_turn(const uint8_t *wav, size_t len, vs_turn_t *out) {     // all at once (push-to-talk, or when streaming failed)
    memset(out, 0, sizeof *out);
    esp_http_client_handle_t h = client("/api/sat/turn", HTTP_METHOD_POST, 60000, true);
    esp_http_client_set_header(h, "Content-Type", "audio/wav");
    esp_err_t e = esp_http_client_open(h, len);
    if (e != ESP_OK) { ESP_LOGE(TAG, "turn: can't reach the hub (%s)", esp_err_to_name(e)); esp_http_client_cleanup(h); return false; }
    size_t sent = 0;
    while (sent < len) { int w = esp_http_client_write(h, (const char *)wav + sent, len - sent > 8192 ? 8192 : len - sent); if (w <= 0) break; sent += w; }
    vs_t[T_SENT] = esp_timer_get_time();
    return turn_reply(h, out, sent);
}
// Streamed: the upload starts while the person is still talking (chunked body; the WAV's sizes say "until the end")
static size_t st_sent;
void *hub_turn_begin(void) {
    esp_http_client_handle_t h = client("/api/sat/turn", HTTP_METHOD_POST, 60000, true);
    esp_http_client_set_header(h, "Content-Type", "audio/wav");
    if (esp_http_client_open(h, -1) != ESP_OK) { esp_http_client_cleanup(h); return NULL; }
    st_sent = 0;
    return h;
}
bool hub_turn_chunk(void *h, const void *d, int len) {
    char x[12]; int k = snprintf(x, sizeof x, "%x\r\n", len);
    if (esp_http_client_write(h, x, k) != k) return false;
    for (int o = 0; o < len;) { int w = esp_http_client_write(h, (const char *)d + o, len - o); if (w <= 0) return false; o += w; }
    if (esp_http_client_write(h, "\r\n", 2) != 2) return false;
    st_sent += len; return true;
}
bool hub_turn_finish(void *h, vs_turn_t *out) {
    memset(out, 0, sizeof *out);
    if (esp_http_client_write(h, "0\r\n\r\n", 5) != 5) { esp_http_client_cleanup(h); return false; }
    vs_t[T_SENT] = esp_timer_get_time();
    return turn_reply(h, out, st_sent);
}
void hub_turn_abort(void *h) { if (h) esp_http_client_cleanup(h); }

// the reply's WAV: any rate / channel count, 16-bit. Downloaded into PSRAM (made 16 kHz mono on the way) by this task while
// a separate player task feeds the speaker from PSRAM — Wi-Fi pauses (measured up to 650 ms) no longer reach the speaker.
// Playback starts once enough is buffered that the rest arrives in time (from the download speed so far), at least 0.5 s.
typedef struct { int16_t *pcm; size_t cap; volatile size_t w, need; volatile bool done; volatile int under; size_t played; SemaphoreHandle_t fin; } pbuf_t;
static void player_task(void *arg) {
    pbuf_t *p = arg; size_t r = 0;
    while (!p->done && p->w < p->need) vTaskDelay(pdMS_TO_TICKS(10));
    if (p->w) {
        vs_t[T_SOUND] = esp_timer_get_time();
        ESP_LOGI(TAG, "play: starts with %.2f s buffered%s", p->w / 16000.0, p->done ? " (all of it)" : "");
        audio_amp(true);
        while (1) {
            size_t w = p->w;
            if (r < w) { size_t k = w - r > 1024 ? 1024 : w - r; audio_play_pcm16(p->pcm + r, k); r += k; }
            else if (p->done) break;
            else {                                  // ran dry: wait for 0.5 s more (or the end) instead of stuttering
                p->under++; size_t want = r + 8000;
                while (!p->done && p->w < want) vTaskDelay(pdMS_TO_TICKS(10));
            }
        }
        static const int16_t z[1600]; audio_play_pcm16(z, 1600);   // 0.1 s of silence so the last word isn't cut by the amplifier
        audio_amp(false);
    }
    vs_t[T_PLAYEND] = esp_timer_get_time();
    p->played = r;
    xSemaphoreGive(p->fin);
    vTaskDeleteWithCaps(NULL);
}
bool hub_play(const char *path) {
    if (!path || !path[0]) return false;
    esp_http_client_handle_t h = client(path, HTTP_METHOD_GET, 30000, true);
    int64_t t_req = esp_timer_get_time();
    if (esp_http_client_open(h, 0) != ESP_OK) { esp_http_client_cleanup(h); return false; }
    int64_t len = esp_http_client_fetch_headers(h);
    int st = esp_http_client_get_status_code(h);
    uint8_t hd[12];
    if (st != 200 || rd(h, hd, 12) != 12 || memcmp(hd, "RIFF", 4) || memcmp(hd + 8, "WAVE", 4)) { ESP_LOGE(TAG, "play: %d, not a WAV", st); esp_http_client_cleanup(h); return false; }
    vs_t[T_AUDIO] = esp_timer_get_time();
    int rate = 16000, ch = 1, bits = 16; bool data = false; uint32_t dsz = 0;
    while (!data) {                                     // walk the chunks to "data"
        uint8_t c[8]; if (rd(h, c, 8) != 8) break;
        uint32_t sz = c[4] | c[5] << 8 | c[6] << 16 | (uint32_t)c[7] << 24;
        if (!memcmp(c, "fmt ", 4)) { uint8_t f[40] = { 0 }; int k = sz < sizeof f ? sz : sizeof f; rd(h, f, k); for (uint32_t s = k; s < sz; s++) rd(h, f, 1);
            ch = f[2] | f[3] << 8; rate = f[4] | f[5] << 8 | f[6] << 16 | f[7] << 24; bits = f[14] | f[15] << 8; }
        else if (!memcmp(c, "data", 4)) { data = true; dsz = sz; }
        else { uint8_t x[64]; while (sz > 0) { int k = sz > sizeof x ? sizeof x : sz; if (rd(h, x, k) != k) break; sz -= k; } }
    }
    if (!data || bits != 16 || ch < 1 || rate < 8000) { ESP_LOGE(TAG, "play: %d Hz %d ch %d bit — can't play", rate, ch, bits); esp_http_client_cleanup(h); return false; }
    // the whole clip, as 16 kHz mono, in PSRAM (data size from the WAV, else the HTTP length, else up to 60 s)
    uint64_t in_frames = (dsz && dsz != 0xFFFFFFFF) ? dsz / (2 * ch) : (len > 44 ? (uint64_t)(len - 44) / (2 * ch) : (uint64_t)rate * 60);
    pbuf_t p = { .cap = (size_t)(in_frames * VS_RATE / rate) + 64, .fin = xSemaphoreCreateBinary() };
    if (p.cap > (size_t)VS_RATE * 90) p.cap = VS_RATE * 90;
    p.pcm = heap_caps_malloc(p.cap * 2, MALLOC_CAP_SPIRAM);
    const int IN = 2048;
    int16_t *in = heap_caps_malloc(IN * ch * 2, MALLOC_CAP_SPIRAM);
    if (!p.pcm || !in || !p.fin) { if (p.fin) vSemaphoreDelete(p.fin); ESP_LOGE(TAG, "play: no memory for %u samples", (unsigned)p.cap); free(p.pcm); free(in); esp_http_client_cleanup(h); return false; }
    ESP_LOGI(TAG, "play %s: %d Hz, %d ch, %.1f s — request→first byte %d ms", path, rate, ch, (double)in_frames / rate, (int)((vs_t[T_AUDIO] - t_req) / 1000));
    p.need = 8000;                                      // 0.5 s until the download speed is known
    TaskHandle_t pt = NULL;
    if (xTaskCreatePinnedToCoreWithCaps(player_task, "player", 4096, &p, 6, &pt, 1, MALLOC_CAP_SPIRAM) != pdPASS) { ESP_LOGE(TAG, "play: no player task"); vSemaphoreDelete(p.fin); free(p.pcm); free(in); esp_http_client_cleanup(h); return false; }
    double pos = 0, step = (double)rate / VS_RATE; int64_t t0 = esp_timer_get_time(); size_t total = (size_t)(in_frames * VS_RATE / rate); int gap = 0; int64_t last = t0;
    while (p.w < p.cap) {
        int got = rd(h, (uint8_t *)in, IN * ch * 2), frames = got / (ch * 2);
        int64_t now = esp_timer_get_time(); if (now - last > gap) gap = now - last; last = now;
        if (frames <= 0) break;
        for (int i = 0; i < frames; i++) { int s = 0; for (int k = 0; k < ch; k++) s += in[i * ch + k]; in[i] = s / ch; }
        size_t w = p.w;
        while (pos < frames && w < p.cap) { int i = (int)pos; float f = (float)(pos - i); int16_t a = in[i], b = i + 1 < frames ? in[i + 1] : in[i]; p.pcm[w++] = (int16_t)(a + (b - a) * f); pos += step; }
        pos -= frames;
        // enough buffered that the rest downloads before the speaker gets there (download speed so far), + 0.5 s
        double secs = (now - t0) / 1e6; if (secs > 0.05 && w > 0) { double sp = w / secs; double need = total > w && sp < VS_RATE * 4 ? total * (1 - VS_RATE / sp) : 0; if (need < 0) need = 0; p.need = (size_t)need + 8000; }
        p.w = w;
    }
    vs_t[T_DLDONE] = esp_timer_get_time();
    int dl_ms = (int)((vs_t[T_DLDONE] - vs_t[T_AUDIO]) / 1000);
    p.done = true;
    ESP_LOGI(TAG, "play: downloaded %.1f s of audio in %d ms (%d KB/s, longest wait %d ms)", p.w / 16000.0, dl_ms, dl_ms ? (int)((uint64_t)p.w * 2 * rate / VS_RATE / 1024 * 1000 / dl_ms) : 0, gap / 1000);
    free(in);
    esp_http_client_cleanup(h);
    xSemaphoreTake(p.fin, portMAX_DELAY);              // the player finished
    vSemaphoreDelete(p.fin);
    ESP_LOGI(TAG, "played %.1f s · %d underrun%s", p.played / 16000.0, p.under, p.under == 1 ? "" : "s");
    free(p.pcm);
    return p.played > 0;
}
