// Renders the speaker's screens with the firmware's own drawing code (main/lcd_draw.c) to PNGs on the Mac:
//   cc -I main -o build/lcd_preview tools/lcd_preview.c main/lcd_draw.c && build/lcd_preview build/lcd   (then sips → PNG)
#include <stdio.h>
#include <string.h>
#include "lcd_draw.h"

static void shot(const char *dir, const char *name, int v, const char *title, const char *value, const char *sub, const char *heard, const char *reply) {
    view = v;
    lcd_ascii(cur_title, sizeof cur_title, title); lcd_ascii(cur_value, sizeof cur_value, value ? value : "");
    lcd_ascii(cur_sub, sizeof cur_sub, sub ? sub : "");
    char q[160] = ""; if (heard && heard[0]) snprintf(q, sizeof q, "\"%s\"", heard);
    lcd_ascii(cur_heard, sizeof cur_heard, q); lcd_ascii(cur_reply, sizeof cur_reply, reply ? reply : "");
    static uint16_t band[LCD_W * BAND]; static unsigned char rgb[LCD_W * LCD_H * 3];
    for (int y0 = 0; y0 < LCD_H; y0 += BAND) {
        lcd_draw_band(y0, band);
        for (int i = 0; i < LCD_W * BAND; i++) {
            uint16_t c = (uint16_t)((band[i] >> 8) | (band[i] << 8));       // panel byte order → RGB565
            unsigned char *p = rgb + ((y0 * LCD_W) + i) * 3;
            p[0] = (c >> 11) << 3; p[1] = ((c >> 5) & 63) << 2; p[2] = (c & 31) << 3;
        }
    }
    char path[300]; snprintf(path, sizeof path, "%s/%s.ppm", dir, name);
    FILE *f = fopen(path, "wb"); fprintf(f, "P6 %d %d 255\n", LCD_W, LCD_H); fwrite(rgb, 1, sizeof rgb, f); fclose(f);
}
int main(int argc, char **argv) {
    const char *d = argc > 1 ? argv[1] : ".";
    shot(d, "1-code", V_CODE, "Your code", "801 782", NULL, NULL, "Type this code in Valu Dash: Settings > AI > Voice speakers");
    shot(d, "2-weather", V_WEATHER, "Weather", "41°", "High 45 / Low 30", "what's the weather", "It's 41 degrees outside, with a high of 45 and a low of 30.");
    shot(d, "3-state", V_TEXT, "Basement LED 1", "ON", NULL, "is Basement LED 1 on", "Basement LED 1 is on at 80 percent.");
    shot(d, "4-wifi", V_TEXT, "MyHomeWiFi", NULL, NULL, NULL, "Router refused it - use a 2.4 GHz / WPA2 network (reason 2). Join the Wi-Fi \"Valu Speaker setup\" and open 192.168.4.1 to fix it");
    view = V_IDLE; idle = (idle_t){ "8:42", "PM", "Monday, December 7", "Office", "51\x7f", "Rain likely", "High 63 / Low 37", "Say \"Hi ESP\"", false };
    shot(d, "5-idle", V_IDLE, "", NULL, NULL, NULL, NULL);
    idle = (idle_t){ "12:05", "AM", "Thursday, January 1", "Basement Office", "", "", "", "Mic off - press K2", true };
    shot(d, "6-idle-noweather-muted", V_IDLE, "", NULL, NULL, NULL, NULL);
    return 0;
}
