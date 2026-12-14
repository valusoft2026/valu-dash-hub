// Optional Waveshare 2inch LCD Module (ST7789V, 240×320, SPI) on the pin header:
// DIN/MOSI GPIO 9, SCLK GPIO 4, CS GPIO 3, DC GPIO 7, RST GPIO 6, BL GPIO 5 (high = on), VCC 3V3.
// Shows display.title / value (big), what was heard, and the reply. With no screen attached the SPI writes go nowhere.
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"
#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_panel_vendor.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "driver/ledc.h"
#include <time.h>
#include <sys/time.h>
#include "lcd_draw.h"
#include "app.h"

static esp_lcd_panel_handle_t panel;
static SemaphoreHandle_t lock;
static uint16_t *bands[2];                   // two bands: one is drawn while the other is still going out over SPI (DMA)
static SemaphoreHandle_t sent;               // a band finished sending — before this, its buffer must not be touched
static bool IRAM_ATTR on_sent(esp_lcd_panel_io_handle_t io, esp_lcd_panel_io_event_data_t *e, void *ctx) {
    BaseType_t w = pdFALSE; xSemaphoreGiveFromISR(sent, &w); return w == pdTRUE;
}
/// draw the whole screen, band by band. (Before 0.3.0 one buffer was redrawn while the previous band was still being sent:
/// tall glyphs that cross bands came out as blocks.)
static void redraw(void) {
    int inflight = 0;
    for (int y0 = 0, k = 0; y0 < LCD_H; y0 += BAND, k ^= 1) {
        if (inflight == 2) { xSemaphoreTake(sent, pdMS_TO_TICKS(200)); inflight--; }   // bands[k] is free again
        lcd_draw_band(y0, bands[k]);
        esp_lcd_panel_draw_bitmap(panel, 0, y0, LCD_W, y0 + BAND, bands[k]);
        inflight++;
    }
    while (inflight--) xSemaphoreTake(sent, pdMS_TO_TICKS(200));
}

// backlight: on = always full · dim = full while something happens, low after 30 s · off = dark after 30 s (lights up again
// for every new message: the wake word, a reply, the pairing code)
static volatile int64_t last_activity;
static int bl_now = -1;
static void bl_set(int duty) { if (duty != bl_now) { bl_now = duty; ledc_set_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_1, duty); ledc_update_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_1); } }
void lcd_backlight_apply(void) {
    // the idle screen takes the hub's setting at once; anything else is lit fully, then dims / goes dark after 30 s
    bool idle = vs_state == ST_IDLE && (view == V_IDLE || esp_timer_get_time() - last_activity > 30 * 1000000LL);
    if (!strcmp(vset.screen, "on") || !idle) bl_set(1023);
    else if (!strcmp(vset.screen, "off")) bl_set(0);
    else bl_set(90);
}
static char code_v[16], code_h[120];        // the last pairing code: a short message (volume, mic) goes back to it while pairing
static volatile int64_t idle_at;             // when to go back to the idle screen (0 = not scheduled)
static void show(int v, const char *title, const char *value, const char *sub, const char *heard, const char *reply) {
#if CONFIG_VS_LCD
    if (!panel) return;
    xSemaphoreTake(lock, portMAX_DELAY);
    view = v;
    last_activity = esp_timer_get_time(); idle_at = last_activity + 8000000LL;
    lcd_ascii(cur_title, sizeof cur_title, title ? title : "Valu Dash");
    lcd_ascii(cur_value, sizeof cur_value, value);
    lcd_ascii(cur_sub, sizeof cur_sub, sub);
    char q[160]; snprintf(q, sizeof q, "\"%s\"", heard ? heard : "");
    lcd_ascii(cur_heard, sizeof cur_heard, heard && heard[0] ? q : "");
    lcd_ascii(cur_reply, sizeof cur_reply, reply);
    redraw();
    xSemaphoreGive(lock);
#endif
}
char vs_room[48];
struct vs_wx vs_wx;
volatile int vs_utc_off; volatile bool vs_utc_known;
void lcd_idle_after(int ms) { int64_t t = esp_timer_get_time() + ms * 1000LL; if (t > idle_at) idle_at = t; }
static int idle_min = -1; static bool idle_muted; static const char *idle_wake;
void lcd_idle(void) {
#if CONFIG_VS_LCD
    if (!panel) return;
    time_t now = time(NULL); struct tm tm;
    if (vs_utc_known) { time_t l = now + vs_utc_off * 60; gmtime_r(&l, &tm); } else localtime_r(&now, &tm);
    xSemaphoreTake(lock, portMAX_DELAY);
    view = V_IDLE; idle_at = 0;
    if (tm.tm_year >= 124) {                                  // the clock is set (SNTP)
        int h = tm.tm_hour % 12; snprintf(idle.clock, sizeof idle.clock, "%d:%02d", h ? h : 12, tm.tm_min);
        strcpy(idle.ampm, tm.tm_hour < 12 ? "AM" : "PM");
        strftime(idle.date, sizeof idle.date, "%A, %B %e", &tm);
        char *dd = strstr(idle.date, "  "); if (dd) memmove(dd, dd + 1, strlen(dd));      // "%e" pads the day
    } else { idle.clock[0] = idle.ampm[0] = idle.date[0] = 0; }
    lcd_ascii(idle.room, sizeof idle.room, vs_room);
    if (vs_wx.have) { lcd_ascii(idle.temp, sizeof idle.temp, vs_wx.temp); lcd_ascii(idle.wtext, sizeof idle.wtext, vs_wx.text); lcd_ascii(idle.hilo, sizeof idle.hilo, vs_wx.hilo); }
    else idle.temp[0] = idle.wtext[0] = idle.hilo[0] = 0;
    idle.muted = vs_muted;
    const char *w = voice_wake_name();
    if (vs_muted) strcpy(idle.bottom, "Mic off - press K2");
    else if (w) { char b[64]; snprintf(b, sizeof b, "Say \"%s\"", w); lcd_ascii(idle.bottom, sizeof idle.bottom, b); }
    else strcpy(idle.bottom, "Hold BOOT and talk");
    idle_min = tm.tm_min; idle_muted = vs_muted; idle_wake = w;
    ESP_LOGI("lcd", "idle screen: %s %s · %s · %s · %s%s%s", idle.clock[0] ? idle.clock : "(no time yet)", idle.ampm, idle.date, idle.room, vs_wx.have ? idle.temp : "no weather", vs_wx.have ? " " : "", idle.bottom);
    redraw();
    xSemaphoreGive(lock);
#endif
}
static void bl_task(void *a) {
    while (1) {
        lcd_backlight_apply();
        int64_t now = esp_timer_get_time();
        // 0.5.2: a short message shown while pairing (K1 / K3 "Volume 70%", K2) goes back to the code — before, it stayed up
        if (vs_state == ST_PAIRING && view == V_TEXT && idle_at && now >= idle_at && code_v[0]) { ESP_LOGI("lcd", "back to the pairing code"); lcd_code(code_v, code_h); }
        else if (vs_state == ST_IDLE && view != V_CODE) {
            if (view != V_IDLE && idle_at && now >= idle_at) lcd_idle();
            else if (view == V_IDLE) { time_t t = time(NULL); struct tm tm; if (vs_utc_known) { t += vs_utc_off * 60; gmtime_r(&t, &tm); } else localtime_r(&t, &tm);
                                       if (tm.tm_min != idle_min || vs_muted != idle_muted || voice_wake_name() != idle_wake || (!idle.clock[0] && tm.tm_year >= 124)) lcd_idle(); }   // minute / K2 / wake word / clock set
        }
        vTaskDelay(pdMS_TO_TICKS(500));
    }
}
void lcd_show(const char *title, const char *value, const char *heard, const char *reply) { show(V_TEXT, title, value, NULL, heard, reply); }
void lcd_code(const char *code, const char *hint) { strlcpy(code_v, code ? code : "", sizeof code_v); strlcpy(code_h, hint ? hint : "", sizeof code_h); show(V_CODE, "Your code", code, NULL, NULL, hint); }
void lcd_idle_in(int ms) { idle_at = esp_timer_get_time() + ms * 1000LL; }
void lcd_show_turn(const vs_turn_t *t) {
    bool weather = !strcmp(t->tile, "weather");
    // a "say" tile's value is the reply itself: show it once, as the reply
    const char *value = !strcmp(t->tile, "say") ? NULL : (t->value[0] ? t->value : NULL);
    show(weather ? V_WEATHER : V_TEXT, t->title[0] ? t->title : (weather ? "Weather" : NULL), value, t->sub, t->heard, t->reply);
}
/// the screen's two DMA buffers, taken first thing at start-up (internal RAM runs short once Wi-Fi and the speech models are up)
void lcd_reserve(void) {
#if CONFIG_VS_LCD
    bands[0] = heap_caps_malloc(LCD_W * BAND * 2, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    bands[1] = heap_caps_malloc(LCD_W * BAND * 2, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
#endif
}
void lcd_start(void) {
#if CONFIG_VS_LCD
    lock = xSemaphoreCreateMutex();
    if (!bands[0] || !bands[1]) { ESP_LOGE("lcd", "no memory for the screen — running without it"); return; }   // lcd_reserve() failed
    sent = xSemaphoreCreateCounting(2, 0);
    spi_bus_config_t bus = { .sclk_io_num = 4, .mosi_io_num = 9, .miso_io_num = -1, .quadwp_io_num = -1, .quadhd_io_num = -1, .max_transfer_sz = LCD_W * BAND * 2 };
    if (spi_bus_initialize(SPI3_HOST, &bus, SPI_DMA_CH_AUTO) != ESP_OK) return;
    esp_lcd_panel_io_handle_t io;
    esp_lcd_panel_io_spi_config_t ioc = { .dc_gpio_num = 7, .cs_gpio_num = 3, .pclk_hz = 40 * 1000 * 1000, .lcd_cmd_bits = 8, .lcd_param_bits = 8, .spi_mode = 0, .trans_queue_depth = 4, .on_color_trans_done = on_sent };
    if (esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t)SPI3_HOST, &ioc, &io) != ESP_OK) return;
    esp_lcd_panel_dev_config_t pc = { .reset_gpio_num = 6, .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB, .bits_per_pixel = 16 };
    if (esp_lcd_new_panel_st7789(io, &pc, &panel) != ESP_OK) { panel = NULL; return; }
    esp_lcd_panel_reset(panel); esp_lcd_panel_init(panel);
    esp_lcd_panel_invert_color(panel, true);
    esp_lcd_panel_disp_on_off(panel, true);
    ledc_timer_config_t lt = { .speed_mode = LEDC_LOW_SPEED_MODE, .duty_resolution = LEDC_TIMER_10_BIT, .timer_num = LEDC_TIMER_1, .freq_hz = 5000, .clk_cfg = LEDC_AUTO_CLK };
    ledc_timer_config(&lt);
    ledc_channel_config_t lc = { .gpio_num = 5, .speed_mode = LEDC_LOW_SPEED_MODE, .channel = LEDC_CHANNEL_1, .timer_sel = LEDC_TIMER_1, .duty = 1023 };
    ledc_channel_config(&lc);                       // backlight (GPIO 5, high = on), dimmable
    if (xTaskCreatePinnedToCore(bl_task, "backlight", 2560, NULL, 2, NULL, 0) != pdPASS) ESP_LOGE("task", "couldn't start backlight (internal RAM %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    ESP_LOGI("lcd", "screen set up (ST7789V 240×320)");
#endif
}
