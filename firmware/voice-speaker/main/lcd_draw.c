// The screen's drawing (see lcd_draw.h). Font: font.h (Menlo Bold, 10×18), scaled ×2/×3/×4 for titles and big values.
#include <string.h>
#include <stdio.h>
#include "font.h"
#include "lcd_draw.h"
#include "bigfont.h"

int view = V_TEXT;
idle_t idle;
char cur_title[64] = "Valu Dash", cur_value[64], cur_heard[160], cur_reply[400], cur_sub[96];

static inline uint16_t rgb(uint8_t r, uint8_t g, uint8_t b) { uint16_t c = ((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3); return (c >> 8) | (c << 8); }

/// draw text (scaled, centred, wrapped at the screen edge, max `lines`) into the band covering rows y0…y0+BAND
/// draw text (scaled, centred, word-wrapped, at most `lines` lines; the last one ends in "…" when cut) into the band y0…y0+BAND
static void text(uint16_t *band, int y0, int top, const char *s, int scale, uint16_t col, int lines) {
    int per = (LCD_W - 12) / (FONT_W * scale); if (per < 1 || per > 60) return;
    const char *p = s;
    for (int l = 0; l < lines && *p; l++) {
        while (*p == ' ') p++;
        int n = strlen(p), cut = n;
        if (n > per) { cut = per; for (int i = per; i > per / 2; i--) if (p[i] == ' ') { cut = i; break; } }
        char line[64]; memcpy(line, p, cut); line[cut] = 0;
        if (l == lines - 1 && cut < n) { if (cut > per - 3) cut = per - 3; line[cut] = 0; strcat(line, "..."); }
        int len = strlen(line), x0 = (LCD_W - len * FONT_W * scale) / 2, ty = top + l * (FONT_H * scale + 2);
        for (int i = 0; i < len; i++) {
            unsigned char c = line[i]; if (c < 32 || c > 127) c = '?';
            for (int gy = 0; gy < FONT_H * scale; gy++) {
                int y = ty + gy - y0; if (y < 0 || y >= BAND) continue;
                uint16_t row = font_rows[c - 32][gy / scale];
                for (int gx = 0; gx < FONT_W * scale; gx++) if (row & (0x8000 >> (gx / scale))) band[y * LCD_W + x0 + i * FONT_W * scale + gx] = col;
            }
        }
        p += cut;
    }
}
/// a title: big (×2) when it fits on one line (11 characters), otherwise normal size on up to two lines — never cut short
static void title(uint16_t *band, int y0, int top, const char *s, uint16_t col) {
    if (strlen(s) <= (LCD_W - 12) / (FONT_W * 2)) text(band, y0, top, s, 2, col, 1);
    else text(band, y0, top + 2, s, 1, col, 2);
}
// big digits (bigfont.h): 4-bit alpha blended from bg to col; '\x7f' = degree
static uint16_t mix(uint16_t bg, uint16_t fg, int a) {          // both in panel byte order
    uint16_t b = (bg >> 8) | (bg << 8), f = (fg >> 8) | (fg << 8);
    int r = ((b >> 11) * (15 - a) + (f >> 11) * a) / 15, g = (((b >> 5) & 63) * (15 - a) + ((f >> 5) & 63) * a) / 15, bl = ((b & 31) * (15 - a) + (f & 31) * a) / 15;
    uint16_t c = r << 11 | g << 5 | bl; return (c >> 8) | (c << 8);
}
static int big_width(const char *s) { int w = 0; for (; *s; s++) { const char *k = strchr(big_chars, *s); if (k) w += big_w[k - big_chars]; } return w; }
static void big_text(uint16_t *band, int y0, int top, int x, const char *s, uint16_t col, uint16_t bg) {
    for (; *s; s++) {
        const char *k = strchr(big_chars, *s); if (!k) continue;
        int i = k - big_chars, w = big_w[i];
        for (int gy = 0; gy < BIG_H; gy++) {
            int y = top + gy - y0; if (y < 0 || y >= BAND) continue;
            const uint8_t *row = big_px[i] + gy * (w / 2);
            for (int gx = 0; gx < w; gx++) {
                int a = (gx & 1) ? row[gx / 2] & 15 : row[gx / 2] >> 4;
                if (a && x + gx >= 0 && x + gx < LCD_W) band[y * LCD_W + x + gx] = a == 15 ? col : mix(bg, col, a);
            }
        }
        x += w;
    }
}
static void text_at(uint16_t *band, int y0, int top, int x0, const char *s, uint16_t col) {   // one line, normal size, from x0
    for (int i = 0; s[i]; i++) {
        unsigned char c = s[i]; if (c < 32 || c > 127) c = '?';
        for (int gy = 0; gy < FONT_H; gy++) {
            int y = top + gy - y0; if (y < 0 || y >= BAND) continue;
            uint16_t row = font_rows[c - 32][gy];
            for (int gx = 0; gx < FONT_W; gx++) if (row & (0x8000 >> gx)) { int x = x0 + i * FONT_W + gx; if (x >= 0 && x < LCD_W) band[y * LCD_W + x] = col; }
        }
    }
}
void lcd_draw_band(int y0, uint16_t *band) {
    uint16_t bg = rgb(10, 14, 24), accent = rgb(90, 170, 255), white = rgb(240, 240, 245), grey = rgb(150, 155, 170), rule = rgb(40, 50, 70), sun = rgb(255, 196, 60);
    bool big = cur_value[0] != 0;
    {
        for (int i = 0; i < LCD_W * BAND; i++) band[i] = bg;
        if (view == V_IDLE) {                                              // idle: room, clock, date, weather, how to talk
            int dy = idle.temp[0] ? 0 : 64;                                   // no weather: the clock block sits in the middle
            text(band, y0, 12 + dy, idle.room, 1, grey, 1);
            if (idle.clock[0]) {
                int w = big_width(idle.clock), aw = idle.ampm[0] ? (int)strlen(idle.ampm) * FONT_W + 4 : 0, x = (LCD_W - w - aw) / 2;
                big_text(band, y0, 40 + dy, x, idle.clock, white, bg);
                if (aw) text_at(band, y0, 48 + dy, x + w + 4, idle.ampm, grey);
                text(band, y0, 110 + dy, idle.date, 1, grey, 1);
            }
            if (idle.temp[0]) {
                for (int y = 0; y < BAND; y++) if (y0 + y == 142) for (int x = 20; x < 220; x++) band[y * LCD_W + x] = rule;
                big_text(band, y0, 154, (LCD_W - big_width(idle.temp)) / 2, idle.temp, sun, bg);
                text(band, y0, 222, idle.wtext, 1, white, 1);
                text(band, y0, 244, idle.hilo, 1, grey, 1);
            }
            text(band, y0, 288, idle.bottom, 1, idle.muted ? rgb(255, 90, 80) : accent, 1);
        } else if (view == V_CODE) {                                              // pairing: the code, big
            title(band, y0, 30, cur_title, accent);
            text(band, y0, 110, cur_value, 3, white, 1);                       // "123 456" = 7 × 30 px
            text(band, y0, 220, cur_reply, 1, grey, 4);
        } else if (view == V_WEATHER) {                                    // weather tile: title, big temperature, high / low, then the words
            title(band, y0, 10, cur_title, sun);
            text(band, y0, 52, cur_value, 4, white, 1);
            text(band, y0, 132, cur_sub, 1, grey, 1);
            for (int y = 0; y < BAND; y++) if (y0 + y == 160) for (int x = 20; x < 220; x++) band[y * LCD_W + x] = rule;
            if (cur_heard[0]) text(band, y0, 170, cur_heard, 1, grey, 1);
            text(band, y0, cur_heard[0] ? 194 : 170, cur_reply, 1, white, cur_heard[0] ? 6 : 7);
        } else {
            for (int y = 0; y < BAND; y++) if (y0 + y == 118) for (int x = 20; x < 220; x++) band[y * LCD_W + x] = rule;
            title(band, y0, 10, cur_title, accent);
            if (big) text(band, y0, 50, cur_value, 3, white, 1);                 // value, large
            if (cur_heard[0]) text(band, y0, 128, cur_heard, 1, grey, 2);        // what was heard
            text(band, y0, cur_heard[0] ? 170 : 128, cur_reply, 1, white, cur_heard[0] ? 7 : 9);   // the reply
        }
    }
}
/// the font is ASCII: typographic quotes, dashes, ellipsis and degrees become their plain versions, other UTF-8 is dropped
void lcd_ascii(char *d, size_t n, const char *s) {
    size_t o = 0;
    for (const unsigned char *p = (const unsigned char *)(s ? s : ""); *p && o + 4 < n; ) {
        if (*p < 0x80) { d[o++] = *p++; continue; }
        const char *r = "";
        if (p[0] == 0xE2 && p[1] == 0x80) { unsigned c = p[2]; r = c == 0x98 || c == 0x99 ? "'" : c == 0x9C || c == 0x9D ? "\"" : c == 0x93 || c == 0x94 ? "-" : c == 0xA6 ? "..." : ""; }
        else if (p[0] == 0xC2 && p[1] == 0xB0) r = "\x7f";       // ° (font slot 127)
        while (*r && o + 1 < n) d[o++] = *r++;
        p++; while ((*p & 0xC0) == 0x80) p++;
    }
    d[o] = 0;
}
