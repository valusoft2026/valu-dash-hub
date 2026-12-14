#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_app_desc.h"
#define VS_FW_VERSION (esp_app_get_description()->version)   // CONFIG_APP_PROJECT_VER in sdkconfig.defaults = manifest "version"; sent as x-fw
#define VS_RATE 16000                       // recording and playback: 16 kHz mono 16-bit

typedef enum { ST_BOOT, ST_SETUP, ST_WIFI, ST_FINDHUB, ST_PAIRING, ST_IDLE, ST_LISTENING, ST_THINKING, ST_SPEAKING, ST_UPDATING, ST_ERROR } vs_state_t;
extern volatile vs_state_t vs_state;
void vs_set_state(vs_state_t s);
const char *vs_state_name(vs_state_t s);

// cfg.c — what the speaker remembers (NVS): Wi-Fi, the hub's address, its key
typedef struct { char ssid[33], pass[65], hub[96], key[96], code[8]; } vs_cfg_t;   // code: the pairing code, kept until paired
extern vs_cfg_t cfg;
// set on the hub's speaker page, sent with every hello reply (and kept, so they apply from the next start)
typedef struct { char wake[40]; int volume, sense, led; char screen[8]; bool speak, chime; } vs_settings_t;
extern vs_settings_t vset;
void settings_load(void);
void settings_save(void);
void cfg_load(void);
void cfg_save(void);
void cfg_forget_all(void);                  // factory reset: BOOT held 10 s

// leds.c — the 7-LED ring shows the state
void leds_start(void);                      // brightness: vset.led

// wifi.c — Wi-Fi: saved network, Improv over USB serial, "Valu Speaker setup" access point
void wifi_start(void);                      // connects to the saved network, or opens the setup access point
bool wifi_up(void);
bool wifi_try(const char *ssid, const char *pass, int timeout_ms);   // join + save on success (Improv, setup page)
void wifi_wait(void);
void wifi_mac(char out[18]);                // aa:bb:cc:dd:ee:ff
void improv_start(void);                    // Improv Wi-Fi over the USB serial port (ESP Web Tools sets Wi-Fi)
void setup_ap_start(void);                  // access point "Valu Speaker setup" + small page at 192.168.4.1
void setup_ap_start_screen(void);           // its instructions on the screen
void log_lock(void);
void log_unlock(void);

// hub.c — find the hub, pair, talk, updates
void hub_find(void);                        // UDP "VALU-SPEAKER?" → 47899 until found (or the saved one answers)
void hub_pair(void);                        // 6-digit code → /api/sat/pair/hello|poll → key (only when there's no key)
void hub_tasks_start(void);                 // hello every 60 s, firmware check every 6 h
typedef struct { char heard[256]; char reply[512]; char tile[16]; char title[64]; char value[64]; char sub[96]; char audio[160]; int status; } vs_turn_t;
bool hub_turn(const uint8_t *wav, size_t len, vs_turn_t *out);       // POST api/sat/turn
bool hub_play(const char *path);                                    // GET the reply's WAV and play it

// voice.c — wake word, recording, push-to-talk, playback
void voice_start(void);
void audio_play_pcm16(const int16_t *pcm, size_t samples);           // 16 kHz mono
void audio_amp(bool on);
void say_code(const char *digits);          // the pairing code, spoken (built-in clips)
void voice_wakes(char *out, size_t n);      // every wake word built in, as people see them: "Hi ESP,Alexa,…"
void voice_apply(void);                     // vset changed: wake word, volume, sensitivity
void chime(void);
void *hub_turn_begin(void); bool hub_turn_chunk(void *h, const void *d, int len); bool hub_turn_finish(void *h, vs_turn_t *out); void hub_turn_abort(void *h);
// turn timing (esp_timer µs): wake / button, end of speech, upload sent, hub reply, reply audio headers, first sound
enum { T_WAKE, T_END, T_SENT, T_REPLY, T_AUDIO, T_SOUND, T_DLDONE, T_PLAYEND, T_N };   // T_AUDIO = first audio byte, T_SOUND = playback starts
extern int64_t vs_t[T_N];
void voice_listen(void); void voice_dump(void); void voice_raw(void);   // USB test hooks
extern volatile bool vs_muted;              // K2: microphone off (no wake word, no button talk), ring red
bool vs_claim_push(void); void vs_release_push(void);   // a pushed message takes the speaker only when no conversation is on
void hub_hello_now(void);                   // report a change (volume / mute) straight away

// lcd.c — optional screen
void lcd_reserve(void);                     // first thing: the screen buffers (internal DMA RAM)
void lcd_start(void);
void lcd_show(const char *title, const char *value, const char *heard, const char *reply);
void lcd_show_turn(const vs_turn_t *t);     // heard, reply, title/value; the weather tile
void lcd_code(const char *code, const char *hint);                   // the pairing code, big
void lcd_backlight_apply(void);             // vset.screen: on / dim / off (when idle)
void lcd_idle(void);                        // the idle screen: clock, date, room, today's weather, "Say <wake word>"
void lcd_idle_in(int ms);                   // a short message: back to the idle screen (or the pairing code) in ms
void lcd_idle_after(int ms);                // go back to it no sooner than ms from now (after a reply's audio: 5 s)
const char *voice_wake_name(void);          // the wake word in use ("Hi ESP"), NULL when there's none
// from the hub's hello: the room, today's weather (optional) and the hub's UTC offset (optional)
extern char vs_room[48];
extern struct vs_wx { bool have; char temp[12], text[48], hilo[48]; } vs_wx;
extern volatile int vs_utc_off; extern volatile bool vs_utc_known;
