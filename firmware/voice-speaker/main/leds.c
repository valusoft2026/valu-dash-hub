// The LED ring (7 × WS2812 on GPIO 38, Waveshare factory demo): idle · listening · thinking · speaking · error
#include <math.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/idf_additions.h"
#include "led_strip.h"
#include "esp_log.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "app.h"

#define LED_GPIO 38
#define LED_N 7
static led_strip_handle_t strip;

static void put(int i, float r, float g, float b) {
    float k = vset.led / 60.0f;                       // the hub's LED setting (0–100; 60 = as designed)
    led_strip_set_pixel(strip, i, (uint32_t)fminf(255, r * k), (uint32_t)fminf(255, g * k), (uint32_t)fminf(255, b * k));
}
static void leds_task(void *arg) {
    while (1) {
        float t = esp_timer_get_time() / 1e6f;
        vs_state_t s = vs_state;
        if (vs_muted && (s == ST_IDLE || s == ST_LISTENING)) { for (int i = 0; i < LED_N; i++) put(i, 120, 0, 0); led_strip_refresh(strip); vTaskDelay(pdMS_TO_TICKS(100)); continue; }
        for (int i = 0; i < LED_N; i++) {
            switch (s) {
            case ST_BOOT:      put(i, 20, 20, 20); break;
            case ST_WIFI: {    // amber dot going round
                float d = fmodf(t * 6 - i + LED_N * 10, LED_N); put(i, d < 1 ? 90 : 6, d < 1 ? 45 : 3, 0); break; }
            case ST_SETUP: {   // cyan, slow breathing: waiting to be given Wi-Fi
                float k = 0.5f + 0.5f * sinf(t * 2); put(i, 0, 60 * k + 4, 70 * k + 6); break; }
            case ST_FINDHUB: { // amber, two dots going round
                float d = fmodf(t * 6 - i + LED_N * 10, LED_N / 2.0f); put(i, d < 1 ? 90 : 6, d < 1 ? 45 : 3, 0); break; }
            case ST_PAIRING: { // white, slow breathing: showing the code
                float k = 0.35f + 0.65f * (0.5f + 0.5f * sinf(t * 2.5f)); put(i, 90 * k, 90 * k, 100 * k); break; }
            case ST_UPDATING: {   // orange comet
                float d = fmodf(t * 9 - i + LED_N * 10, LED_N); float k = d < 3 ? 1 - d / 3 : 0; put(i, 200 * k + 6, 80 * k + 2, 0); break; }
            case ST_IDLE:      put(i, 3, 5, 9); break;                                   // a faint blue-white glow
            case ST_LISTENING: put(i, 0, 70, 255); break;                                // bright blue
            case ST_THINKING: {   // purple comet
                float d = fmodf(t * 9 - i + LED_N * 10, LED_N); float k = d < 3 ? 1 - d / 3 : 0; put(i, 120 * k + 6, 0, 200 * k + 10); break; }
            case ST_SPEAKING: {   // green breathing
                float k = 0.45f + 0.55f * (0.5f + 0.5f * sinf(t * 7)); put(i, 0, 200 * k, 60 * k); break; }
            case ST_ERROR: {      // red blink
                bool on = fmodf(t * 3, 1) < 0.5f; put(i, on ? 200 : 0, 0, 0); break; }
            }
        }
        led_strip_refresh(strip);
        vTaskDelay(pdMS_TO_TICKS(33));
    }
}
void leds_start(void) {
    led_strip_config_t sc = { .strip_gpio_num = LED_GPIO, .max_leds = LED_N, .led_model = LED_MODEL_WS2812,
                              .color_component_format = LED_STRIP_COLOR_COMPONENT_FMT_RGB };   // as the factory demo
    led_strip_rmt_config_t rc = { .clk_src = RMT_CLK_SRC_DEFAULT, .resolution_hz = 10 * 1000 * 1000 };
    ESP_ERROR_CHECK(led_strip_new_rmt_device(&sc, &rc, &strip));
    led_strip_clear(strip);
    if (xTaskCreatePinnedToCoreWithCaps(leds_task, "leds", 3072, NULL, 3, NULL, 0, MALLOC_CAP_SPIRAM) != pdPASS) ESP_LOGE("task", "couldn't start leds (internal RAM %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
}
