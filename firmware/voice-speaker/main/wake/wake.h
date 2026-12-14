// Custom wake words (microWakeWord models + TFLite Micro) — wake.cc
#pragma once
#include <stdbool.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
// cutoffs (0-255) for Listening 1 / 2 / 3 and the averaging window — set from the offline tests (tools/wake-train/README.md)
#define WAKE_DASH_CUT1 252
#define WAKE_DASH_CUT2 240
#define WAKE_DASH_CUT3 220
#define WAKE_DASH_WIN 5
#define WAKE_VALU_CUT1 252
#define WAKE_VALU_CUT2 248
#define WAKE_VALU_CUT3 236
#define WAKE_VALU_WIN 5
int wake_custom_count(void);
const char *wake_custom_name(int i);           // "Hey Dash"
int wake_custom_find(const char *name);         // -1: not a custom wake word
bool wake_custom_start(int idx, int sense);     // load the model (sense = Listening 1-3)
void wake_custom_stop(void);
void wake_custom_reset(void);                   // after a conversation: start listening afresh
bool wake_custom_feed(const int16_t *pcm, int n);   // 16 kHz mono; true = the wake word was just heard
#ifdef __cplusplus
}
#endif
