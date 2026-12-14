// Custom wake words ("Hey Dash", "Hey Valu"): microWakeWord streaming models (trained on synthetic voices), run with
// TFLite Micro on the cleaned-up microphone audio the speech pipeline (AFE) already gives us. The features are the TFLM
// audio microfrontend with the same settings the models were trained with (pymicro-features): 30 ms window, 10 ms step,
// 40 mel channels 125-7500 Hz, noise reduction, PCAN gain control, log scale. One inference per 3 feature frames (30 ms).
#include <string.h>
#include "esp_log.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "tensorflow/lite/micro/micro_interpreter.h"
#include "tensorflow/lite/micro/micro_mutable_op_resolver.h"
#include "tensorflow/lite/micro/micro_resource_variable.h"
#include "tensorflow/lite/micro/micro_allocator.h"
#include "tensorflow/lite/micro/schema/schema_generated.h"
extern "C" {
#include "tensorflow/lite/experimental/microfrontend/lib/frontend.h"
#include "tensorflow/lite/experimental/microfrontend/lib/frontend_util.h"
#include "wake.h"
}

static const char *TAG = "wake";

extern const uint8_t hey_dash_start[] asm("_binary_hey_dash_tflite_start");
extern const uint8_t hey_valu_start[] asm("_binary_hey_valu_tflite_start");

// cutoff (0-255, the model's quantized probability averaged over `win` inferences) for Listening 1 / 2 / 3 — from the
// offline tests (tools/wake-train): 2 = the trained operating point, 1 = fewer false wakes, 3 = wakes from farther away
static const struct { const char *name; const uint8_t *model; uint8_t cut[3]; uint8_t win; } MODELS[] = {
    { "Hey Dash", hey_dash_start, { WAKE_DASH_CUT1, WAKE_DASH_CUT2, WAKE_DASH_CUT3 }, WAKE_DASH_WIN },
    { "Hey Valu", hey_valu_start, { WAKE_VALU_CUT1, WAKE_VALU_CUT2, WAKE_VALU_CUT3 }, WAKE_VALU_WIN },
};
#define N_MODELS (sizeof MODELS / sizeof *MODELS)
#define ARENA (48 * 1024)
#define STRIDE 3                                  // feature frames per inference (the model's input)

static FrontendState fe;
static bool fe_ok;
static uint8_t *arena;
static tflite::MicroInterpreter *interp;
static tflite::MicroResourceVariables *vars;
static tflite::MicroAllocator *alloc;
static int cur = -1, cut = 255, win = 5;
static int8_t feats[STRIDE * 40]; static int nfeat;
static uint8_t probs[16]; static int np, ignore;
static float in_scale = 1; static int in_zero = 0;
static int64_t busy_us; static int runs;

int wake_custom_count(void) { return N_MODELS; }
const char *wake_custom_name(int i) { return i >= 0 && i < (int)N_MODELS ? MODELS[i].name : NULL; }
int wake_custom_find(const char *name) {
    for (int i = 0; name && i < (int)N_MODELS; i++) if (!strcasecmp(name, MODELS[i].name)) return i;
    return -1;
}

static bool frontend_start(void) {
    if (fe_ok) { FrontendReset(&fe); return true; }
    FrontendConfig c;
    c.window.size_ms = 30; c.window.step_size_ms = 10;
    c.filterbank.num_channels = 40; c.filterbank.lower_band_limit = 125.0; c.filterbank.upper_band_limit = 7500.0;
    c.noise_reduction.smoothing_bits = 10; c.noise_reduction.even_smoothing = 0.025; c.noise_reduction.odd_smoothing = 0.06;
    c.noise_reduction.min_signal_remaining = 0.05;
    c.pcan_gain_control.enable_pcan = 1; c.pcan_gain_control.strength = 0.95; c.pcan_gain_control.offset = 80.0; c.pcan_gain_control.gain_bits = 21;
    c.log_scale.enable_log = 1; c.log_scale.scale_shift = 6;
    fe_ok = FrontendPopulateState(&c, &fe, 16000);
    return fe_ok;
}

static tflite::MicroMutableOpResolver<20> &ops(void) {
    static tflite::MicroMutableOpResolver<20> r; static bool done;
    if (!done) {
        r.AddCallOnce(); r.AddVarHandle(); r.AddReshape(); r.AddReadVariable(); r.AddStridedSlice(); r.AddConcatenation();
        r.AddAssignVariable(); r.AddConv2D(); r.AddMul(); r.AddAdd(); r.AddMean(); r.AddFullyConnected(); r.AddLogistic();
        r.AddQuantize(); r.AddDepthwiseConv2D(); r.AddAveragePool2D(); r.AddMaxPool2D(); r.AddPad(); r.AddPack(); r.AddSplitV();
        done = true;
    }
    return r;
}

void wake_custom_stop(void) {
    if (interp) { interp->~MicroInterpreter(); heap_caps_free(interp); interp = NULL; }
    cur = -1;
}

bool wake_custom_start(int idx, int sense) {
    if (idx < 0 || idx >= (int)N_MODELS) return false;
    if (!frontend_start()) { ESP_LOGE(TAG, "audio features couldn't start"); return false; }
    wake_custom_stop();
    // PSRAM: internal RAM is what Wi-Fi, TLS and the hub task live on (~30 KB left after the speech pipeline)
    if (!arena) arena = (uint8_t *)heap_caps_aligned_alloc(16, ARENA, MALLOC_CAP_SPIRAM);
    if (!arena) { ESP_LOGE(TAG, "no memory for the wake word"); return false; }
    const tflite::Model *m = tflite::GetModel(MODELS[idx].model);
    alloc = tflite::MicroAllocator::Create(arena, ARENA);
    vars = tflite::MicroResourceVariables::Create(alloc, 20);
    void *mem = heap_caps_malloc(sizeof(tflite::MicroInterpreter), MALLOC_CAP_SPIRAM);
    interp = new (mem) tflite::MicroInterpreter(m, ops(), alloc, vars);
    if (interp->AllocateTensors() != kTfLiteOk) { ESP_LOGE(TAG, "%s: model didn't load", MODELS[idx].name); wake_custom_stop(); return false; }
    TfLiteTensor *in = interp->input(0);
    in_scale = in->params.scale; in_zero = in->params.zero_point;
    cur = idx; sense = sense < 1 ? 1 : sense > 3 ? 3 : sense;
    cut = MODELS[idx].cut[sense - 1]; win = MODELS[idx].win;
    wake_custom_reset();
    ESP_LOGI(TAG, "%s ready (internal RAM %u): arena %u of %d bytes used, input %dx%d, cutoff %d/255 over %d", MODELS[idx].name, (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL), (unsigned)interp->arena_used_bytes(), ARENA,
             in->dims->data[1], in->dims->data[2], cut, win);
    return true;
}

void wake_custom_reset(void) {
    nfeat = 0; np = 0; memset(probs, 0, sizeof probs);
    ignore = 33;                                  // ~1 s while the model's internal state fills up again
    if (fe_ok) FrontendReset(&fe);
    if (vars) vars->ResetAll();
}

static bool infer(void) {
    TfLiteTensor *in = interp->input(0);
    memcpy(in->data.int8, feats, sizeof feats);
    int64_t t = esp_timer_get_time();
    if (interp->Invoke() != kTfLiteOk) return false;
    busy_us += esp_timer_get_time() - t; runs++;
    if (runs == 1000) { ESP_LOGI(TAG, "%s: %.1f ms per inference (every 30 ms)", MODELS[cur].name, busy_us / 1000.0 / runs); busy_us = 0; runs = 0; }
    uint8_t p = interp->output(0)->data.uint8[0];
    if (ignore > 0) { ignore--; return false; }
    probs[np++ % win] = p;
    if (np < win) return false;
    int sum = 0; for (int i = 0; i < win; i++) sum += probs[i];
    if (sum / win > cut) { ESP_LOGI(TAG, "%s heard (average %d, cutoff %d)", MODELS[cur].name, sum / win, cut); return true; }
    return false;
}

bool wake_custom_feed(const int16_t *pcm, int n) {
    if (cur < 0 || !interp) return false;
    bool hit = false;
    while (n > 0) {
        size_t used = 0;
        FrontendOutput o = FrontendProcessSamples(&fe, pcm, n, &used);
        pcm += used; n -= used;
        if (o.size == 40) {
            for (int i = 0; i < 40; i++) {             // the feature (uint16 × 0.0390625, as in training), quantized for the model
                int q = (int)((o.values[i] * 0.0390625f) / in_scale + 0.5f) + in_zero;
                feats[nfeat * 40 + i] = q < -128 ? -128 : q > 127 ? 127 : q;
            }
            if (++nfeat == STRIDE) { nfeat = 0; if (!hit && infer()) hit = true; }
        }
        if (used == 0) break;
    }
    if (hit) wake_custom_reset();
    return hit;
}
