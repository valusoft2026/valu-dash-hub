// The screen's drawing — plain C (no ESP-IDF), so tools/lcd_preview.c can render it to a PNG on the Mac.
#pragma once
#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#define LCD_W 240
#define LCD_H 320
#define BAND 20                                  // rows drawn and sent at a time (2 × 9.6 KB of internal DMA RAM)
enum { V_TEXT, V_WEATHER, V_CODE, V_IDLE };
// the idle screen: big clock, date, room, today's weather (when the hub sends it), how to talk to it
typedef struct { char clock[8], ampm[4], date[32], room[48], temp[12], wtext[48], hilo[32], bottom[64]; bool muted; } idle_t;
extern idle_t idle;
extern int view;
extern char cur_title[64], cur_value[64], cur_heard[160], cur_reply[400], cur_sub[96];
void lcd_draw_band(int y0, uint16_t *band);     // rows y0 … y0+BAND-1, RGB565 big-endian (as the panel wants)
void lcd_ascii(char *d, size_t n, const char *s);
