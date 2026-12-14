// Wake word (ESP-SR WakeNet), record until silence (VAD, ≤ 8 s), push-to-talk on BOOT, then the hub turn and the spoken reply.
// The board's microphones / speaker set-up is Waveshare's (board/bsp_board.c, factory_01 demo): 4-slot TDM input "RMNM"
// (playback reference, mic, -, mic), ES8311 output, the speaker amplifier on TCA9555 pin 8.
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include <math.h>
#include "esp_timer.h"
#include "esp_nsn_models.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/queue.h"
#include "freertos/idf_additions.h"   // stacks in PSRAM
#include "driver/gpio.h"
#include "esp_system.h"
#include "esp_log.h"
#include "esp_heap_caps.h"
#include "esp_afe_sr_iface.h"
#include "esp_afe_sr_models.h"
#include "esp_wn_iface.h"
#include "model_path.h"
#include "wake/wake.h"
#include "bsp_board.h"
#include "tca9555_driver.h"
#include "app.h"
volatile bool vs_vol_pressed; volatile int64_t vs_vol_at;     // K1 / K3 used since start: the hub's first answer doesn't overwrite that volume

static const char *TAG = "voice";
static const esp_afe_sr_iface_t *afe;
static esp_afe_sr_data_t *afe_data;
static TaskHandle_t turn_h;

#define BOOT_GPIO 0
#define MAX_SAMPLES (CONFIG_VS_MAX_RECORD_MS * VS_RATE / 1000)
static int16_t *rec;                         // the recording (PSRAM), 16 kHz mono
static size_t rec_n;
typedef enum { REC_OFF, REC_WAKE, REC_PTT } rec_mode_t;
static volatile rec_mode_t rec_mode = REC_OFF;
static volatile bool ptt_down;

void audio_amp(bool on) { Set_EXIO(IO_EXPANDER_PIN_NUM_8, on); vTaskDelay(pdMS_TO_TICKS(on ? 20 : 5)); }
void audio_play_pcm16(const int16_t *pcm, size_t samples) { esp_audio_play(pcm, samples * sizeof(int16_t), portMAX_DELAY); }

// The wake word / sensitivity can change while running: the speech pipeline (AFE) is then rebuilt. The detect task parks
// first (it needs the feed to keep going to get out of fetch()), then the feed task; then the AFE is swapped.
static volatile bool rebuild, detect_parked, feed_parked;
static int16_t *raw4; static volatile int raw_want, raw_got;
static volatile bool raw_turn;                               // "VS rawturn": also keep the four raw channels of the next turn      // "VS raw": the four raw channels
static srmodel_list_t *models;
static char wake_model[32];                  // e.g. "wn9_alexa", or "cw:0" for a custom wake word (wake/wake.cc)
static int custom = -1;                      // the custom wake word in use (0 = Hey Dash), -1 = a WakeNet one
static volatile bool wake_on = true;
static char test_wake[40];                   // USB "VS waketest <name>": this wake word, count only (no conversation), until "VS waketest off"
static int test_hits;         // listening for the wake word (off while recording / answering)
static void wn_off(void) { wake_on = false; if (custom < 0 && afe_data) afe->disable_wakenet(afe_data); }
static void wn_on(void) { if (custom >= 0) wake_custom_reset(); else if (afe_data) afe->enable_wakenet(afe_data); wake_on = true; }

static void feed_task(void *arg) {
    int16_t *buf = NULL; int size = 0;
    while (1) {
        if (rebuild && detect_parked) { feed_parked = true; while (rebuild) vTaskDelay(pdMS_TO_TICKS(10)); feed_parked = false; }
        int chunk = afe->get_feed_chunksize(afe_data), nch = afe->get_feed_channel_num(afe_data), need = chunk * sizeof(int16_t) * nch;
        if (need != size) { free(buf); buf = heap_caps_malloc(need, MALLOC_CAP_SPIRAM); size = need; }
        esp_get_feed_data(true, buf, need);
        // The frame can slip by one 32-bit word after playback (measured: the reference moved from slot 0 to slot 2).
        // The reference is the only slot that's loud while the microphones' twin is silent: follow it.
        if (nch == 4) {
            static bool swap; static int votes;
            int f = need / 8; double e0 = 0, e2 = 0;
            for (int i = 0; i < f; i++) { e0 += (double)buf[4 * i] * buf[4 * i]; e2 += (double)buf[4 * i + 2] * buf[4 * i + 2]; }
            double big = (double)f * 300 * 300;
            if (swap ? (e0 > 16 * e2 + big) : (e2 > 16 * e0 + big)) { if (++votes >= 3) { swap = !swap; votes = 0; ESP_LOGW(TAG, "microphone frame slipped — realigned (%s)", swap ? "swapped" : "normal"); } }
            else votes = 0;
            if (swap) for (int i = 0; i < f; i++) { int16_t t = buf[4 * i]; buf[4 * i] = buf[4 * i + 2]; buf[4 * i + 2] = t; t = buf[4 * i + 1]; buf[4 * i + 1] = buf[4 * i + 3]; buf[4 * i + 3] = t; }
        }
        if (raw_want && raw4 && raw_got < raw_want) { int f = need / (2 * nch), k = raw_want - raw_got < f ? raw_want - raw_got : f; if (nch == 4) memcpy(raw4 + raw_got * 4, buf, k * 8); raw_got += k; }
        afe->feed(afe_data, buf);
    }
}

// wake words built in (sdkconfig.defaults): model name → what people call it
static const struct { const char *model, *name; } WAKES[] = {
    { "hiesp", "Hi ESP" }, { "alexa", "Alexa" }, { "jarvis", "Jarvis" }, { "computer", "Computer" }, { "heywillow", "Hey Willow" },
    { "sophia", "Sophia" }, { "heywanda", "Hey Wanda" }, { "mycroft", "Mycroft" }, { "hijoy", "Hi Joy" },
};
static bool have_wake;
static const char *wake_name(const char *model);
const char *voice_wake_name(void) { return have_wake && wake_model[0] ? wake_name(wake_model) : NULL; }
static const char *wake_name(const char *model) {
    if (!strncmp(model, "cw:", 3)) return wake_custom_name(atoi(model + 3));
    for (int i = 0; i < sizeof WAKES / sizeof *WAKES; i++) if (strstr(model, WAKES[i].model)) return WAKES[i].name;
    return model;
}
void voice_wakes(char *out, size_t n) {          // our own first (Hey Dash = the default), then WakeNet's in WAKES order
    out[0] = 0;
    for (int i = 0; i < wake_custom_count(); i++) { if (out[0]) strlcat(out, ",", n); strlcat(out, wake_custom_name(i), n); }
    for (int w = 0; w < sizeof WAKES / sizeof *WAKES; w++)
        for (int i = 0; models && i < models->num; i++)
            if (!strncmp(models->model_name[i], "wn", 2) && strstr(models->model_name[i], WAKES[w].model)) {
                if (out[0]) strlcat(out, ",", n);
                strlcat(out, WAKES[w].name, n); break;
            }
}
/// the model for a wake word name ("Alexa", "Hey Dash"); none / unknown = Hey Dash (our own), else Hi ESP
static const char *model_for(const char *name) {
    static char cw[16];
    if (test_wake[0]) name = test_wake;
    int c = wake_custom_find(name);
    if (c >= 0 || !name || !name[0]) { snprintf(cw, sizeof cw, "cw:%d", c >= 0 ? c : 0); return cw; }
    const char *first = NULL;
    for (int i = 0; models && i < models->num; i++) {
        if (strncmp(models->model_name[i], "wn", 2)) continue;
        if (!first || strstr(models->model_name[i], "hiesp")) first = models->model_name[i];   // the default: Hi ESP
        if (name && name[0] && !strcasecmp(wake_name(models->model_name[i]), name)) return models->model_name[i];
    }
    if (name && name[0] && wake_custom_count()) { snprintf(cw, sizeof cw, "cw:0"); return cw; }   // unknown: the default, Hey Dash
    return first;
}
static int cur_sense = -1;

static int dsp = 4 | 8;                      // "VS dsp <mask>": 1 BSS (two-mic separation), 2 NS, 4 AEC, 8 AGC                       // false: no wake word model at all — the BOOT button still talks
static esp_afe_sr_data_t *make_afe(const char *model, int sense) {
    afe_config_t *ac = afe_config_init(esp_get_input_format(), models, AFE_TYPE_SR, AFE_MODE_LOW_COST);
    have_wake = model != NULL;
    custom = model && !strncmp(model, "cw:", 3) ? atoi(model + 3) : -1;
    if (custom >= 0 && !wake_custom_start(custom, sense)) {          // our model didn't load: fall back to Hi ESP
        ESP_LOGW(TAG, "%s didn't start — using Hi ESP", wake_custom_name(custom)); custom = -1;
        model = esp_srmodel_filter(models, ESP_WN_PREFIX, "hiesp"); have_wake = model != NULL;
        if (model) strlcpy(wake_model, model, sizeof wake_model); else wake_model[0] = 0;
    }
    if (custom < 0) wake_custom_stop();
    ac->wakenet_init = have_wake && custom < 0;
    ac->wakenet_model_name = custom < 0 ? (char *)model : NULL; ac->wakenet_model_name_2 = NULL;
    // Listening 1-3 (the hub page): 1 = only a clear wake word, ends quickly; 3 = wakes easily, waits longer for pauses
    ac->wakenet_mode = sense >= 3 ? DET_MODE_95 : DET_MODE_90;
    ac->vad_init = true;                                            // voice activity: when the speaker has finished
    ac->vad_mode = sense <= 1 ? VAD_MODE_3 : sense >= 3 ? VAD_MODE_1 : VAD_MODE_2;
    ac->vad_min_noise_ms = 128;                                      // the detector flips quickly; detect_task waits CONFIG_VS_SILENCE_MS
    // background noise: two-microphone separation (BSS), noise suppression, echo cancelling against the speaker's own
    // output (reference slot), and AGC so what goes to the hub peaks around -6 dBFS
    {
    ac->se_init = dsp & 1;
    ac->ns_init = dsp & 2; ac->afe_ns_mode = AFE_NS_MODE_NET; ac->ns_model_name = esp_srmodel_filter(models, ESP_NSNET_PREFIX, NULL);   // WebRTC NS crashed (esp-sr 2.1)
    ac->aec_init = dsp & 4; ac->aec_mode = AEC_MODE_SR_LOW_COST;
    ac->agc_init = dsp & 8; ac->agc_mode = AFE_AGC_MODE_WEBRTC; ac->agc_target_level_dbfs = 6; ac->agc_compression_gain_db = 15;
    ac->vad_min_speech_ms = 96;
    }
    ac->memory_alloc_mode = AFE_MEMORY_ALLOC_MORE_PSRAM;            // keep internal RAM for Wi-Fi, HTTP and the screen
    ac = afe_config_check(ac);
    ESP_LOGI(TAG, "speech pipeline: BSS %d · NS %d · AEC %d · AGC %d (target -%d dBFS) · VAD mode %d · wake %s", ac->se_init, ac->ns_init, ac->aec_init, ac->agc_init, ac->agc_target_level_dbfs, ac->vad_mode, model ? model : "none");
    afe = esp_afe_handle_from_config(ac);
    esp_afe_sr_data_t *d = afe->create_from_config(ac);
    afe_config_free(ac);
    wake_on = true;
    if (d && have_wake && custom < 0) afe->set_wakenet_threshold(d, 1, sense <= 1 ? 0.72f : sense >= 3 ? 0.5f : 0.6f);
    return d;
}
void voice_apply(void) {
    esp_audio_set_play_vol(vset.volume);
    const char *m = model_for(vset.wake);                   // NULL: no wake word model in flash
    if (afe_data && (m ? !strcmp(m, wake_model) : !wake_model[0]) && vset.sense == cur_sense) return;
    if (m) ESP_LOGI(TAG, "wake word: %s (%s), sensitivity %d", wake_name(m), m, vset.sense);
    else { ESP_LOGW(TAG, "no wake word model found (%d speech models) — hold BOOT to talk", models ? models->num : 0);
           lcd_show("No wake word", NULL, NULL, "Hold the BOOT button and talk"); }
    if (!afe_data) { strlcpy(wake_model, m ? m : "", sizeof wake_model); cur_sense = vset.sense; afe_data = make_afe(m, vset.sense); return; }
    rebuild = true;
    for (int i = 0; i < 300 && !(detect_parked && feed_parked); i++) vTaskDelay(pdMS_TO_TICKS(10));
    if (!(detect_parked && feed_parked)) { ESP_LOGW(TAG, "couldn't pause the microphones — wake word unchanged"); rebuild = false; return; }
    afe->destroy(afe_data);
    strlcpy(wake_model, m ? m : "", sizeof wake_model); cur_sense = vset.sense;
    afe_data = make_afe(m, vset.sense);
    rebuild = false;
}

// a short two-note chime when the wake word is heard (vset.chime)
static TaskHandle_t chime_task_h;
static void chime_task(void *a) {
    static int16_t tone[VS_RATE / 10];
    while (1) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        audio_amp(true);
        for (int note = 0; note < 2; note++) {
            float f = note ? 1318.5f : 987.8f;                          // B5 → E6
            for (int i = 0; i < VS_RATE / 10; i++) { float env = i < 160 ? i / 160.0f : 1.0f - (float)i / (VS_RATE / 10); tone[i] = (int16_t)(5000 * env * __builtin_sinf(6.2831853f * f * i / VS_RATE)); }
            audio_play_pcm16(tone, VS_RATE / 10);
        }
        audio_amp(false);
    }
}
void chime(void) { if (chime_task_h) xTaskNotifyGive(chime_task_h); }

// 300 ms of what the microphones heard just before: a sentence that starts as the button goes down, or right on the
// heels of the wake word, keeps its first word ("is it going to rain" arrived as "going to run for them").
#define PRE (VS_RATE * 3 / 10)
static int16_t *pre; static size_t pre_at;      // in PSRAM (internal RAM is for Wi-Fi / HTTP)
static void pre_put(const int16_t *d, int n) {
    if (!pre && !(pre = heap_caps_calloc(PRE, 2, MALLOC_CAP_SPIRAM))) return;
    for (int i = 0; i < n; i++) { pre[pre_at] = d[i]; pre_at = (pre_at + 1) % PRE; }
}
static volatile bool listen_req;             // USB test hook "VS listen": as if the wake word was heard
static int speech_ms, onset; static float onset_e;
static volatile size_t speech_from;     // where the question starts (300 ms before its onset) — what the hub gets
static float floor_rms, peak_rms, room_rms = 30;   // room_rms: a slow noise-floor tracker while idle           // end of speech: the room's level (pre-roll) and the loudest part of the sentence
static float frame_rms(const int16_t *d, int n) { double s = 0; for (int i = 0; i < n; i++) s += (double)d[i] * d[i]; return n ? sqrtf(s / n) : 0; }
static volatile int rec_state;                  // 1 recording, 2 finished (send), 3 nothing to send
static volatile float stream_gain;              // set when speech starts: the level for the hub (peak ~ -6 dBFS)
int64_t vs_t[T_N];
// Who may use the speaker: a conversation (recording → reply) or a pushed message — never both at once
static portMUX_TYPE claim_mux = portMUX_INITIALIZER_UNLOCKED;
static volatile bool pushing;
bool vs_claim_push(void) {
    bool ok; taskENTER_CRITICAL(&claim_mux); ok = !pushing && rec_mode == REC_OFF && vs_state == ST_IDLE; if (ok) pushing = true; taskEXIT_CRITICAL(&claim_mux); return ok;
}
void vs_release_push(void) { pushing = false; }
static bool claim_talk(rec_mode_t m) {      // the detect task, before it starts recording
    bool ok; taskENTER_CRITICAL(&claim_mux); ok = !pushing && rec_mode == REC_OFF && vs_state == ST_IDLE; if (ok) rec_mode = m; taskEXIT_CRITICAL(&claim_mux); return ok;
}
static void start_rec(rec_mode_t m) {
    memset(vs_t, 0, sizeof vs_t); vs_t[T_WAKE] = esp_timer_get_time();
    for (int i = 0; i < PRE; i++) rec[i] = pre ? pre[(pre_at + i) % PRE] : 0;      // the pre-roll, oldest first
    rec_n = PRE; rec_mode = m; stream_gain = 0; speech_from = 0; rec_state = 1; vs_set_state(ST_LISTENING); if (turn_h) xTaskNotifyGive(turn_h);
    floor_rms = room_rms < 20 ? 20 : room_rms; peak_rms = 0; speech_ms = 0;     // not the pre-roll: after a wake word it holds the wake word
    if (raw_turn) { if (!raw4) raw4 = heap_caps_malloc(VS_RATE * 8 * 4 * 2, MALLOC_CAP_SPIRAM); raw_got = 0; raw_want = VS_RATE * 8; raw_turn = false; }
    ESP_LOGI(TAG, "listening (%s)…", m == REC_PTT ? "button" : "wake word");
}
static void end_rec(bool send) {
    rec_mode_t m = rec_mode; rec_mode = REC_OFF; vs_t[T_END] = esp_timer_get_time();
    if (!send || rec_n < PRE + VS_RATE / 3) { ESP_LOGI(TAG, "nothing to send (%.2f s)", rec_n / (float)VS_RATE); rec_state = 3; if (have_wake) wn_on(); vs_set_state(ST_IDLE); return; }
    // how loud: peak, RMS, clipped samples (a sanity check on the microphone gain)
    int peak = 0, clip = 0; double sum = 0;
    for (size_t i = 0; i < rec_n; i++) { int a = rec[i] < 0 ? -rec[i] : rec[i]; if (a > peak) peak = a; if (a >= 32000) clip++; sum += (double)rec[i] * rec[i]; }
    ESP_LOGI(TAG, "recorded %.2f s (%s; incl. %d ms before) · peak %d (%.0f dBFS) · RMS %.0f · clipped %d · sent at x%.1f",
             rec_n / (float)VS_RATE, m == REC_PTT ? "button" : "wake word", PRE * 1000 / VS_RATE, peak, 20 * log10f(peak / 32768.0f + 1e-9f), sqrt(sum / rec_n), clip, stream_gain);
    rec_state = 2;
    // Thinking the moment you stop talking — here, not in the turn task, which may be stuck sending the rest over a slow Wi-Fi moment
    vs_set_state(ST_THINKING); lcd_show(NULL, NULL, NULL, "Thinking...");
}

static void detect_task(void *arg) {
    int silence_ms = 0; bool spoke = false;
    while (1) {
        if (rebuild) { detect_parked = true; while (rebuild) vTaskDelay(pdMS_TO_TICKS(10)); detect_parked = false; rec_mode = REC_OFF; continue; }
        afe_fetch_result_t *r = afe->fetch(afe_data);
        if (!r || r->ret_value == ESP_FAIL) continue;
        int samples = r->data_size / sizeof(int16_t), ms = samples * 1000 / VS_RATE;
        if (rec_mode == REC_OFF) {
            pre_put(r->data, samples);
            float e = frame_rms(r->data, samples);       // falls fast, rises slowly: the floor, not the talking
            room_rms = e < room_rms ? room_rms * 0.9f + e * 0.1f : room_rms * 0.998f + e * 0.002f;
        }
        if (vs_muted && rec_mode == REC_OFF) continue;              // K2: microphone off
        bool woke = have_wake && rec_mode == REC_OFF && wake_on &&
                    (custom >= 0 ? wake_custom_feed(r->data, samples) : r->wakeup_state == WAKENET_DETECTED);
        if (woke && test_wake[0]) {                                       // wake word test: count it, don't start a conversation
            test_hits++; ESP_LOGI(TAG, "[waketest] %s heard — #%d at %lld ms", voice_wake_name(), test_hits, esp_timer_get_time() / 1000);
            if (custom < 0) afe->enable_wakenet(afe_data);
            continue;
        }
        if ((woke || listen_req) && claim_talk(REC_WAKE)) {
            if (woke) { if (custom >= 0) ESP_LOGI(TAG, "wake word heard (%s)", wake_custom_name(custom)); else ESP_LOGI(TAG, "wake word heard (model %d, word %d)", r->wakenet_model_index, r->wake_word_index); }
            listen_req = false;
            if (have_wake) wn_off();
            spoke = false; silence_ms = 0;
            if (vset.chime) chime();
            start_rec(REC_WAKE);
            continue;
        }
        if (ptt_down && claim_talk(REC_PTT)) { if (have_wake) wn_off(); spoke = true; start_rec(REC_PTT); }
        if (rec_mode == REC_OFF) continue;
        size_t room = MAX_SAMPLES - rec_n, k = samples < room ? samples : room;
        memcpy(rec + rec_n, r->data, k * sizeof(int16_t)); rec_n += k;
        if (rec_mode == REC_PTT) {                               // push-to-talk: until the button is let go (or 8 s)
            if (!ptt_down || rec_n >= MAX_SAMPLES) end_rec(true);
            continue;
        }
        // quiet = the VAD says so, or the level fell back near the room's (the VAD alone took hum/fans for speech: 5-8 s)
        // speech has started after ~100 ms clearly above the room (the VAD alone also fired on music / hum)
        float e = frame_rms(r->data, samples);
        bool loud = e > floor_rms * 2.2f && e > peak_rms * 0.12f;
        if (!spoke) {
            onset = loud && r->vad_state == VAD_SPEECH ? onset + 1 : 0;
            if (onset >= 3) { spoke = true; silence_ms = 0; onset_e = e; { size_t b = rec_n - samples * 3; speech_from = b > PRE ? b - PRE : 0; } ESP_LOGI(TAG, "speech starts at %d ms (level %.0f, room %.0f)", (int)((rec_n - PRE) * 1000 / VS_RATE), e, floor_rms); }
        } else if (loud) { silence_ms = 0; speech_ms += ms;
            if (!stream_gain && speech_ms >= 500) { float g = 3000.0f / (onset_e > 1 ? onset_e : 1); stream_gain = g < 1 ? 1 : g > 16 ? 16 : g; } }   // confirmed: start the upload
        else silence_ms += ms;
        // a short blip (the end of the wake word: it fires before "...P" is over) isn't the question — keep waiting for it
        if (rec_mode == REC_WAKE && spoke && speech_ms < 500 && silence_ms >= 400) { spoke = false; onset = 0; speech_ms = 0; silence_ms = 0; ESP_LOGI(TAG, "short sound (the wake word's end?) — still waiting"); }
        if (spoke && e > peak_rms) peak_rms = e;
        if (rec_n >= MAX_SAMPLES) end_rec(true);                                         // 8 s
        else if (spoke && silence_ms >= (vset.sense <= 1 ? 550 : vset.sense >= 3 ? 900 : CONFIG_VS_SILENCE_MS)) end_rec(true);   // finished talking (Listening 1: 0.55 s, 2: 0.7 s, 3: 0.9 s quiet)
        else if (!spoke && rec_n >= PRE + (size_t)VS_RATE * 4) end_rec(false);           // said nothing in 4 s
    }
}

void voice_waketest(const char *name) {
    if (!strcmp(name, "off")) test_wake[0] = 0; else strlcpy(test_wake, name, sizeof test_wake);
    test_hits = 0; ESP_LOGI(TAG, "[waketest] %s", test_wake[0] ? test_wake : "off — back to the hub's wake word");
    voice_apply();
}
// ---- USB test hooks: "VS listen", "VS dump" (the last recording, as sent), "VS raw" (3 s of the four raw channels)
void voice_listen(void) { listen_req = true; }
static void wav_header_ch(uint8_t *h, size_t frames, int chn);
static void dump(const char *tag, const uint8_t *hdr, int hl, const uint8_t *data, size_t n);
void voice_dsp(int mask) { dsp = mask; cur_sense = -1; voice_apply(); ESP_LOGI(TAG, "dsp %d: internal RAM %u", mask, (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL)); }
void voice_raw_turn(void) { raw_turn = true; }
void voice_raw_dump(void) { uint8_t h[44]; int n = raw_got; wav_header_ch(h, n, 4); dump("RAW", h, 44, (const uint8_t *)raw4, (size_t)n * 8); }
static void dump(const char *tag, const uint8_t *hdr, int hl, const uint8_t *data, size_t n) {
    static const char b64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    log_lock();
    printf("\n-----%s-BEGIN %u-----\n", tag, (unsigned)(hl + n));
    uint8_t in[57]; char out[80]; size_t pos = 0, total = hl + n;
    while (pos < total) {
        int k = 0; while (k < 57 && pos < total) { in[k++] = pos < (size_t)hl ? hdr[pos] : data[pos - hl]; pos++; }
        int o = 0;
        for (int i = 0; i < k; i += 3) {
            uint32_t v = in[i] << 16 | (i + 1 < k ? in[i + 1] << 8 : 0) | (i + 2 < k ? in[i + 2] : 0);
            out[o++] = b64[v >> 18 & 63]; out[o++] = b64[v >> 12 & 63]; out[o++] = i + 1 < k ? b64[v >> 6 & 63] : '='; out[o++] = i + 2 < k ? b64[v & 63] : '=';
        }
        out[o++] = '\n'; fwrite(out, 1, o, stdout);
    }
    printf("-----%s-END-----\n", tag); fflush(stdout);
    log_unlock();
}
static void wav_header_ch(uint8_t *h, size_t frames, int ch);
static size_t last_n;
void voice_dump(void) {
    if (!last_n) { ESP_LOGW(TAG, "no recording yet"); return; }
    uint8_t h[44]; wav_header_ch(h, last_n, 1); dump("WAV", h, 44, (const uint8_t *)rec, last_n * 2);
}
void voice_raw_tone(void) {                      // "VS raw tone": the same, with a tone from the speaker (finds the reference slot)
    int16_t *t = heap_caps_malloc(VS_RATE, MALLOC_CAP_SPIRAM); if (!t) return;
    for (int i = 0; i < VS_RATE / 2; i++) t[i] = (int16_t)(6000 * __builtin_sinf(6.2831853f * 1000 * i / VS_RATE));
    vTaskDelay(pdMS_TO_TICKS(1000)); audio_amp(true); audio_play_pcm16(t, VS_RATE / 2); audio_amp(false); free(t);
}
void voice_raw(void) {
    if (!raw4) raw4 = heap_caps_malloc(VS_RATE * 3 * 4 * 2, MALLOC_CAP_SPIRAM);
    raw_got = 0; raw_want = VS_RATE * 3;
    ESP_LOGI(TAG, "recording 3 s of the raw channels…");
    while (raw_got < raw_want) vTaskDelay(pdMS_TO_TICKS(50));
    raw_want = 0;
    uint8_t h[44]; wav_header_ch(h, VS_RATE * 3, 4); dump("RAW", h, 44, (const uint8_t *)raw4, VS_RATE * 3 * 4 * 2);
}

static void wav_header_ch(uint8_t *h, size_t frames, int chn) {
    uint32_t data = frames * 2 * chn, riff = 36 + data, rate = VS_RATE, byterate = VS_RATE * 2 * chn;
    memcpy(h, "RIFF", 4); memcpy(h + 4, &riff, 4); memcpy(h + 8, "WAVEfmt ", 8);
    uint32_t fmt = 16; uint16_t pcm = 1, ch = chn, align = 2 * chn, bits = 16;
    memcpy(h + 16, &fmt, 4); memcpy(h + 20, &pcm, 2); memcpy(h + 22, &ch, 2); memcpy(h + 24, &rate, 4); memcpy(h + 28, &byterate, 4);
    memcpy(h + 32, &align, 2); memcpy(h + 34, &bits, 2); memcpy(h + 36, "data", 4); memcpy(h + 40, &data, 4);
}
static void wav_header(uint8_t *h, size_t samples) { wav_header_ch(h, samples, 1); }

static inline int16_t lim(float y) { float a = fabsf(y); if (a > 24000) a = 24000 + (a - 24000) * 0.25f; if (a > 32767) a = 32767; return (int16_t)(y < 0 ? -a : a); }
static void turn_task(void *arg) {
    uint8_t *wav = heap_caps_malloc(44 + MAX_SAMPLES * 2, MALLOC_CAP_SPIRAM);
    int16_t *blk = heap_caps_malloc(4096 * 2, MALLOC_CAP_SPIRAM);
    vs_turn_t *t = heap_caps_malloc(sizeof *t, MALLOC_CAP_SPIRAM);
    while (1) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        // upload while the person talks: open now, send from the moment speech starts (the level is known then)
        void *h = wifi_up() ? hub_turn_begin() : NULL;
        bool streaming = h != NULL;
        if (streaming) { uint8_t hd[44]; wav_header(hd, 0); uint32_t big = 0xFFFFFFFF; memcpy(hd + 4, &big, 4); memcpy(hd + 40, &big, 4); streaming = hub_turn_chunk(h, hd, 44); }
        size_t sent = 0, backlog = 0; float g = 0; bool started = false, shown = false;
        while (1) {
            int st = rec_state; size_t n = rec_n;
            if (st == 3) break;
            if (st == 2 && !shown) { shown = true; backlog = n > sent ? n - (started ? sent : speech_from) : 0; }   // (Thinking is shown by end_rec)
            if (!g && stream_gain > 0) g = stream_gain;
            if (g && !started) { sent = speech_from; started = true; }
            if (!g && st == 2) { if (!started) { sent = speech_from; started = true; } int pk = 1; for (size_t i = 0; i < n; i++) { int a = rec[i] < 0 ? -rec[i] : rec[i]; if (a > pk) pk = a; } g = 16384.0f / pk; g = g < 1 ? 1 : g > 16 ? 16 : g; }
            while (streaming && g && n > sent && (n - sent >= 1600 || st == 2)) {
                int k = n - sent > 4096 ? 4096 : n - sent;
                for (int i = 0; i < k; i++) blk[i] = lim(rec[sent + i] * g);
                if (!hub_turn_chunk(h, blk, k * 2)) { ESP_LOGW(TAG, "streaming to the hub broke — sending it whole"); streaming = false; break; }
                sent += k;
            }
            if (st == 2 && (!streaming || sent >= n)) break;
            vTaskDelay(pdMS_TO_TICKS(30));
        }
        if (rec_state == 3) { hub_turn_abort(h); continue; }      // nothing said: the hub never sees it
        size_t from = speech_from, n = rec_n - from; last_n = rec_n;
        if (streaming) ESP_LOGI(TAG, "upload: %.1f s of audio still to send when you stopped talking", backlog / (float)VS_RATE);
        bool ok;
        if (streaming) ok = hub_turn_finish(h, t);
        else { hub_turn_abort(h); wav_header(wav, n); for (size_t i = 0; i < n; i++) ((int16_t *)(wav + 44))[i] = lim(rec[from + i] * (g ? g : 1)); ok = wifi_up() && hub_turn(wav, 44 + n * 2, t); }
        if (ok) {
            ESP_LOGI(TAG, "heard: “%s”", t->heard);
            ESP_LOGI(TAG, "reply: “%s”", t->reply);
            if (t->title[0] || t->value[0]) ESP_LOGI(TAG, "display (%s): %s = %s %s", t->tile, t->title, t->value, t->sub);
            lcd_show_turn(t);
            if (t->audio[0] && vset.speak) { vs_set_state(ST_SPEAKING); if (!hub_play(t->audio)) ESP_LOGW(TAG, "couldn't play the reply"); }
            else if (!vset.speak) ESP_LOGI(TAG, "replies are not spoken (setting) — shown only");
            #define MS(a, b) (vs_t[b] && vs_t[a] ? (int)((vs_t[b] - vs_t[a]) / 1000) : -1)
            ESP_LOGI(TAG, "timing: talking %d ms · upload done +%d ms · hub reply +%d ms · audio first byte +%d ms · playback starts +%d ms · download done +%d ms · playback ends +%d ms · end of speech → sound %d ms",
                     MS(T_WAKE, T_END), MS(T_END, T_SENT), MS(T_SENT, T_REPLY), MS(T_REPLY, T_AUDIO), MS(T_AUDIO, T_SOUND), MS(T_AUDIO, T_DLDONE), MS(T_SOUND, T_PLAYEND), MS(T_END, T_SOUND));
            vs_set_state(ST_IDLE); lcd_idle_after(5000);   // back to the clock 8 s after the reply showed, at least 5 s after its audio
        } else {
            ESP_LOGE(TAG, "the turn failed (status %d)", t->status);
            vs_set_state(ST_ERROR); lcd_show(NULL, NULL, NULL, t->status == 0 ? "Couldn't reach the hub" : "The hub couldn't answer that");
            vTaskDelay(pdMS_TO_TICKS(2500)); vs_set_state(ST_IDLE); lcd_idle_after(3000);
        }
        if (have_wake) wn_on();
    }
}

// Buttons: BOOT (GPIO 0) = hold to talk, 10 s = reset. On the TCA9555 (active low, as Waveshare's demo): K1 = EXIO 9 =
// volume up, K2 = EXIO 10 = microphone on/off, K3 = EXIO 11 = volume down. The fifth button, RST, resets the chip in hardware.
volatile bool vs_muted;
extern esp_io_expander_handle_t io_expander;
static void volume_step(int d) {
    int v = vset.volume + d; v = v < 0 ? 0 : v > 100 ? 100 : v;
    if (v == vset.volume) return;
    vs_vol_pressed = true; vs_vol_at = esp_timer_get_time(); vset.volume = v; settings_save(); esp_audio_set_play_vol(v);
    char t[16]; snprintf(t, sizeof t, "%d%%", v); lcd_show("Volume", t, NULL, NULL); lcd_idle_in(2500);
    ESP_LOGI(TAG, "volume %d (button)", v);
    static int16_t tick[VS_RATE / 25];               // a short tick at the new volume
    for (int i = 0; i < VS_RATE / 25; i++) tick[i] = (int16_t)(4000 * __builtin_sinf(6.2831853f * 880 * i / VS_RATE) * (1.0f - (float)i / (VS_RATE / 25)));
    audio_amp(true); audio_play_pcm16(tick, VS_RATE / 25); audio_amp(false);
    hub_hello_now();
}
// The volume step saves the setting to flash. Writing flash turns the cache off, and a task whose stack is in PSRAM must
// not be running then (0.5.0: K1 / K3 crashed the speaker — "assert failed: spi_flash_disable_interrupts_caches_and_other_cpu
// … esp_task_stack_is_sane_cache_disabled()", keys_task's stack is in PSRAM). The keys hand the step to this worker, whose
// stack is in internal RAM; presses that come quicker than it works add up into one step.
static QueueHandle_t volq;
static void vol_task(void *arg) {
    int8_t d;
    while (1) {
        if (xQueueReceive(volq, &d, portMAX_DELAY) != pdTRUE) continue;
        int sum = d; int8_t more;
        while (xQueueReceive(volq, &more, 0) == pdTRUE) sum += more;
        volume_step(sum);
    }
}
static void volume_key(int d) { int8_t x = (int8_t)d; if (!volq || xQueueSend(volq, &x, 0) != pdTRUE) ESP_LOGW(TAG, "volume: busy, press again"); }
volatile uint8_t vs_key_fake;    // serial "VS key 1|2|3": a press of K1 / K2 / K3, read by this same task (tests)
static void keys_task(void *arg) {
    bool last[3] = { false };
    while (1) {
        uint32_t m = 0xffff;
        if (io_expander && esp_io_expander_get_level(io_expander, IO_EXPANDER_PIN_NUM_9 | IO_EXPANDER_PIN_NUM_10 | IO_EXPANDER_PIN_NUM_11, &m) == ESP_OK) {
            uint8_t f = vs_key_fake; vs_key_fake = 0;
            bool k[3] = { !(m & IO_EXPANDER_PIN_NUM_9) || (f & 1), !(m & IO_EXPANDER_PIN_NUM_10) || (f & 2), !(m & IO_EXPANDER_PIN_NUM_11) || (f & 4) };
            if (k[0] && !last[0]) volume_key(+10);
            if (k[2] && !last[2]) volume_key(-10);
            if (k[1] && !last[1]) {
                vs_muted = !vs_muted;
                ESP_LOGI(TAG, "microphone %s (K2)", vs_muted ? "off" : "on");
                lcd_show(vs_muted ? "Mic off" : "Mic on", NULL, NULL, vs_muted ? "Press K2 again to listen" : NULL); lcd_idle_after(0);
                hub_hello_now();
            }
            for (int i = 0; i < 3; i++) last[i] = k[i];
        }
        vTaskDelay(pdMS_TO_TICKS(40));
    }
}
static void button_task(void *arg) {
    gpio_config_t io = { .pin_bit_mask = 1ULL << BOOT_GPIO, .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE };
    gpio_config(&io);
    int held = 0;
    while (1) {
        bool down = gpio_get_level(BOOT_GPIO) == 0;
        if (down != ptt_down) { ptt_down = down; ESP_LOGI(TAG, "BOOT %s", down ? "pressed — talk" : "released"); }
        held = down ? held + 20 : 0;
        if (held == 8000) lcd_show("Keep holding", NULL, NULL, "Hold BOOT 10 seconds to forget Wi-Fi, the hub and the pairing");
        if (held >= 10000) {                     // factory reset: Wi-Fi, hub, key
            ESP_LOGW(TAG, "BOOT held 10 s — forgetting everything and restarting");
            lcd_show("Reset", NULL, NULL, "Forgetting Wi-Fi and pairing..."); vs_set_state(ST_ERROR);
            cfg_forget_all(); vTaskDelay(pdMS_TO_TICKS(1500)); esp_restart();
        }
        vTaskDelay(pdMS_TO_TICKS(20));
    }
}

// the pairing code, spoken once: "Your speaker code is 1 2 3, 4 5 6" (clips built in: main/clips, macOS voice Samantha)
#define CLIP(n) extern const uint8_t n##_start[] asm("_binary_" #n "_pcm_start"); extern const uint8_t n##_end[] asm("_binary_" #n "_pcm_end");
CLIP(intro) CLIP(d0) CLIP(d1) CLIP(d2) CLIP(d3) CLIP(d4) CLIP(d5) CLIP(d6) CLIP(d7) CLIP(d8) CLIP(d9)
static void play_clip(const uint8_t *a, const uint8_t *b) { audio_play_pcm16((const int16_t *)a, (b - a) / 2); }
static void gap(int ms) { static int16_t z[1600]; for (int i = 0; i < ms / 100; i++) audio_play_pcm16(z, 1600); }
void say_code(const char *digits) {
    const uint8_t *s[10] = { d0_start, d1_start, d2_start, d3_start, d4_start, d5_start, d6_start, d7_start, d8_start, d9_start };
    const uint8_t *e[10] = { d0_end, d1_end, d2_end, d3_end, d4_end, d5_end, d6_end, d7_end, d8_end, d9_end };
    vs_state_t was = vs_state; vs_set_state(ST_SPEAKING);
    audio_amp(true); gap(200);
    play_clip(intro_start, intro_end); gap(300);
    for (int i = 0; digits[i]; i++) { int d = digits[i] - '0'; if (d < 0 || d > 9) continue; play_clip(s[d], e[d]); gap(i == 2 ? 500 : 200); }
    gap(200); audio_amp(false);
    vs_set_state(was);
}

#define RAM(what) ESP_LOGI(TAG, "internal RAM %6u after %s", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL), what)
void voice_start(void) {
    RAM("start");
    ESP_ERROR_CHECK(esp_board_init(VS_RATE, 1, 16));      // playback 16 kHz mono 16-bit (the driver widens it for the codec)
    RAM("codecs");
    tca9555_driver_init();
    audio_amp(false);
    rec = heap_caps_malloc(MAX_SAMPLES * sizeof(int16_t), MALLOC_CAP_SPIRAM);
    models = esp_srmodel_init("model");
    for (int i = 0; models && i < models->num; i++) ESP_LOGI(TAG, "speech model: %s", models->model_name[i]);
    RAM("model list");
    voice_apply();                               // volume, wake word, sensitivity (saved settings)
    RAM("speech pipeline");

    if (xTaskCreatePinnedToCoreWithCaps(feed_task, "feed", 8192, NULL, 5, NULL, 0, MALLOC_CAP_SPIRAM) != pdPASS) ESP_LOGE("task", "couldn't start feed (internal RAM %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    if (xTaskCreatePinnedToCoreWithCaps(detect_task, "detect", 8192, NULL, 5, NULL, 1, MALLOC_CAP_SPIRAM) != pdPASS) ESP_LOGE("task", "couldn't start detect (internal RAM %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    if (xTaskCreatePinnedToCore(turn_task, "turn", 8192, NULL, 4, &turn_h, 1) != pdPASS) ESP_LOGE("task", "couldn't start turn (internal RAM %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    volq = xQueueCreate(8, sizeof(int8_t));
    if (xTaskCreatePinnedToCore(vol_task, "vol", 4096, NULL, 4, NULL, 0) != pdPASS) ESP_LOGE("task", "couldn't start vol (internal RAM %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));   // internal-RAM stack: it writes flash
    if (xTaskCreatePinnedToCoreWithCaps(keys_task, "keys", 4096, NULL, 4, NULL, 0, MALLOC_CAP_SPIRAM) != pdPASS) ESP_LOGE("task", "couldn't start keys");
    if (xTaskCreatePinnedToCore(button_task, "ptt", 3072, NULL, 4, NULL, 0) != pdPASS) ESP_LOGE("task", "couldn't start ptt (internal RAM %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    if (xTaskCreatePinnedToCoreWithCaps(chime_task, "chime", 3072, NULL, 4, &chime_task_h, 1, MALLOC_CAP_SPIRAM) != pdPASS) ESP_LOGE("task", "couldn't start chime (internal RAM %u)", (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
}
