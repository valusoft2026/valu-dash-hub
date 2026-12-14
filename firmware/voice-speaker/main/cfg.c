// What the speaker remembers between restarts (NVS namespace "vs"). Nothing secret is built into the firmware.
#include <string.h>
#include "nvs_flash.h"
#include "nvs.h"
#include "esp_log.h"
#include "app.h"

vs_cfg_t cfg;
static void get(nvs_handle_t h, const char *k, char *v, size_t n) { size_t l = n; if (nvs_get_str(h, k, v, &l) != ESP_OK) v[0] = 0; }
void cfg_load(void) {
    memset(&cfg, 0, sizeof cfg);
    nvs_handle_t h; if (nvs_open("vs", NVS_READONLY, &h) != ESP_OK) return;
    get(h, "ssid", cfg.ssid, sizeof cfg.ssid); get(h, "pass", cfg.pass, sizeof cfg.pass);
    get(h, "hub", cfg.hub, sizeof cfg.hub); get(h, "key", cfg.key, sizeof cfg.key); get(h, "code", cfg.code, sizeof cfg.code);
    nvs_close(h);
    ESP_LOGI("cfg", "Wi-Fi %s · hub %s · key %s", cfg.ssid[0] ? cfg.ssid : "(none)", cfg.hub[0] ? cfg.hub : "(not found yet)", cfg.key[0] ? "saved" : "(not paired)");
}
void cfg_save(void) {
    nvs_handle_t h; if (nvs_open("vs", NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_str(h, "ssid", cfg.ssid); nvs_set_str(h, "pass", cfg.pass); nvs_set_str(h, "hub", cfg.hub); nvs_set_str(h, "key", cfg.key); nvs_set_str(h, "code", cfg.code);
    nvs_commit(h); nvs_close(h);
}
void cfg_forget_all(void) {
    nvs_handle_t h; if (nvs_open("vs", NVS_READWRITE, &h) == ESP_OK) { nvs_erase_all(h); nvs_commit(h); nvs_close(h); }
    memset(&cfg, 0, sizeof cfg);
}

vs_settings_t vset = { .wake = "", .volume = 70, .sense = 2, .led = 60, .screen = "dim", .speak = true, .chime = true };   // = the hub's SAT_DEF
void settings_load(void) {
    nvs_handle_t h; if (nvs_open("vs", NVS_READONLY, &h) != ESP_OK) return;
    vs_settings_t v; size_t n = sizeof v;
    if (nvs_get_blob(h, "set", &v, &n) == ESP_OK && n == sizeof v) vset = v;
    nvs_close(h);
}
void settings_save(void) {
    nvs_handle_t h; if (nvs_open("vs", NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_blob(h, "set", &vset, sizeof vset); nvs_commit(h); nvs_close(h);
}
