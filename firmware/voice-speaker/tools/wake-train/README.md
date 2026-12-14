# Custom wake words "Hey Dash" and "Hey Valu" (firmware 0.5.0)

## Method — microWakeWord (not ESP-SR custom WakeNet)
- ESP-SR custom WakeNet models are trained by Espressif as a paid service from thousands of real recordings — not
  something we can train here. microWakeWord trains a small streaming TFLite model from synthetic speech on a Mac.
- Model: mixednet, stride 3, int8 in / uint8 out, 62.4 KB each, embedded in the app (`main/wake/models/`).
- On the ESP32-S3: TFLite Micro (esp-tflite-micro), 48 KB arena in PSRAM (26.5 KB used), 3.6 ms per inference every
  30 ms (~12 % of one core). WakeNet is not loaded when a custom word is chosen → ~69 KB internal RAM free (vs ~32 KB).
- Detection (`wake.cc`): probability averaged over 5 inferences (150 ms), wake when > cutoff; 1 s ignored after a wake.
  Cutoffs per Listening level in `main/wake/wake.h`.

| | Listening 1 | 2 | 3 |
|---|---|---|---|
| Hey Dash | 252 | 240 | 220 |
| Hey Valu | 252 | 248 | 236 |

## Training (scripts here; $WAKE = a scratch folder with ~40 GB free)
1. Python 3.11 venv with microWakeWord (`mww`) + piper-sample-generator (`psg`, model en_US-libritts_r-medium, ~900 voices).
2. `gen.sh` — positives ("hey dash", "hey, dash!", "hay dash" / "hey value", "hey, valu!", "hey val you") and 40 confusable phrases.
3. Downloads: MIT room impulse responses, AudioSet bal_train shard 09 (train) / 08 (held out), FMA small, the
   microWakeWord precomputed negatives (speech, dinner_party, no_speech, dinner_party_eval).
4. `prep.py <dash|valu>` — augmented features (reverb, background noise −5…10 dB SNR); the other word's positives are negatives.
5. `mkcfg.py` + `train.sh <word> <steps>` — 30000 steps (v1, **shipped**).
6. v2 attempt (`gen2.sh`, `gen3.sh`, `prep2.py`, `mkcfg2.py`, `train2.sh`: more positives, 22 hard near-miss
   negatives, stronger augmentation, 40000 steps) — **rejected**: Hey Dash recall +8 % but false wakes on TV 0 → 8.8/h and
   near-miss talk 16 → 54/h; Hey Valu recall −10 %.
7. Evaluate: `evalw.py <word> <model>` (held-out table), `evaltalk.py`, `phr.py` (per-phrase triggers).
8. Device: flash, then `devtest.py "Hey Dash" out.json "pos:<clips>/*.wav" ["neg:<file>.wav"]` (USB `VS waketest <name>`).

Data licences: AudioSet / FMA / the HF negative sets are for research/personal use — the trained models are fine
for this house; check licences before any commercial use.

## Results — offline simulation (held-out; Listening 2)
Positives: 93 per word spoken by **macOS voices** (31 voices × 3 rates — a different TTS than training). Distance
simulated with a synthetic room (direct 1/d + diffuse tail, RT60 0.5 s); noise = held-out AudioSet non-speech;
TV/talk = held-out AudioSet speech/TV/radio clips.

| Condition | Hey Dash (cut 240) | Hey Valu (cut 248) |
|---|---|---|
| 1 m, quiet | 85 % | 72 % |
| 3 m, quiet | 83 % | 57 % |
| 5 m, quiet | 81 % | 54 % |
| 3 m, noise 10 dB SNR | 63 % | 54 % |
| 3 m, noise 5 dB | 56 % | 45 % |
| 3 m, noise 0 dB | 36 % | 33 % |
| 3 m, TV/talk 10 dB | 66 % | 55 % |
| 3 m, TV/talk 5 dB | 50 % | 41 % |

| False wakes per hour | Hey Dash | Hey Valu |
|---|---|---|
| TV / radio / talk (AudioSet, 0.34 h) | 0 | 5.8 |
| Music (FMA, 0.17 h) | 0 | 0 |
| Dinner-party talk (15 h) | 0 | 0 |
| Scripted near-miss talk ("dash cam", "great value", "hey Dan"…, 0.86 h) | 16 | 27 |

Listening 3 (more sensitive): Hey Dash cut 220 → 85/85/82 % quiet 1/3/5 m, 0 TV, 0 dinner, 23/h near-miss;
Hey Valu cut 236 → 76/62/59 %, 5.8 TV, 0.33 dinner, 37/h near-miss.

## Results — on the speaker (0.5.0, clips played from the Mac's USB speakers ~1 m away)
| Run | Hey Dash | Hey Valu | built-in "Computer" |
|---|---|---|---|
| Dec 8 run 1 (earlier build, same models, cut 240) | 9/20 | 8/20 | 9/20 |
| Dec 8 run 2 (final cutoffs; playback quieter — baseline fell too) | 0/20 | 2/20 | 2/20 |
| False wakes, 6.1 min AudioSet TV/talk | 0 | 0 | — |
| False wakes, 6.1 min near-miss talk | 0 | 0 | — |

The Mac-speaker playback is the limit (the built-in word does no better); real-voice tests are needed.

## In-room test (needs a person)
1. Over USB: `VS waketest Hey Dash` (counts wakes as `[waketest] … heard` in the log, starts no conversation;
   `VS waketest off` to stop) — or pick the word in Settings → Voice speakers.
2. Say it 20× at 1 m, 3 m, 5 m; again at 3 m with the TV on at normal volume. Count the `[waketest]` lines.
3. Leave the TV / talk radio on for 1 h with nobody saying it; count `[waketest]` lines = false wakes per hour.
4. Repeat for Hey Valu. If it misses too often, use Listening 3; if it false-wakes, Listening 1.
