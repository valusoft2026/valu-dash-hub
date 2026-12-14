// Valu Dash voice speaker — main: set up Wi-Fi (saved, Improv, or the setup access point) → find the hub → pair → talk
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "nvs_flash.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_heap_caps.h"
#include <stdlib.h>
#include <time.h>
#include "esp_netif_sntp.h"
#include "app.h"

static const char *TAG = "vs";
volatile vs_state_t vs_state = ST_BOOT;
const char *vs_state_name(vs_state_t s) {
    static const char *n[] = { "boot", "setup", "wifi", "find-hub", "pairing", "idle", "listening", "thinking", "speaking", "updating", "error" };
    return n[s];
}
void vs_set_state(vs_state_t s) { if (s != vs_state) { ESP_LOGI(TAG, "state: %s → %s", vs_state_name(vs_state), vs_state_name(s)); vs_state = s; } }

void app_main(void) {
    esp_err_t e = nvs_flash_init();
    if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) { nvs_flash_erase(); nvs_flash_init(); }
    lcd_reserve();
    improv_start();                         // first: ESP Web Tools asks for Wi-Fi a few seconds after flashing
    const esp_partition_t *run = esp_ota_get_running_partition();
    ESP_LOGI(TAG, "Valu Dash voice speaker %s (%s)", VS_FW_VERSION, run ? run->label : "?");
    cfg_load();
    settings_load();
    leds_start();
    vs_set_state(ST_WIFI);
    wifi_start();                           // first: Wi-Fi needs its buffers in internal RAM before the speech models take it
    ESP_LOGI(TAG, "internal RAM free after Wi-Fi: %u", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    voice_start();                          // board, microphones, speaker, wake word
    ESP_LOGI(TAG, "internal RAM free after speech: %u (PSRAM %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL), (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
    lcd_start();
    lcd_show("Buttons", NULL, NULL, "BOOT: hold to talk (hold 10 s = reset).  K1: volume up.  K3: volume down.  K2: microphone off / on.  RST: restart.");
    ESP_LOGI(TAG, "buttons: BOOT talk (10 s reset) · K1 volume + · K3 volume - · K2 mic off/on · RST restart (hardware)");
    vTaskDelay(pdMS_TO_TICKS(5000));        // Wi-Fi keeps joining meanwhile
    if (!cfg.ssid[0]) setup_ap_start_screen();
    if (cfg.ssid[0]) lcd_show("Valu Dash", NULL, NULL, "Joining Wi-Fi...");
    wifi_wait();
    vs_set_state(ST_FINDHUB);
    lcd_show("Valu Dash", NULL, NULL, "Finding your hub...");
    // the clock: SNTP; the time zone until the hub sends its UTC offset: CONFIG_VS_TZ (POSIX)
    setenv("TZ", CONFIG_VS_TZ, 1); tzset();
    esp_sntp_config_t sc = ESP_NETIF_SNTP_DEFAULT_CONFIG("pool.ntp.org"); esp_netif_sntp_init(&sc);
    hub_find();
    hub_pair();                             // only when there's no key yet
    vs_set_state(ST_IDLE);
    hub_tasks_start();
    ESP_LOGI(TAG, "ready — say the wake word, or hold BOOT and talk");
}
