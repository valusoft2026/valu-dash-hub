# Valu Dash voice speaker (ESP-IDF 5.5.1)

Board: Waveshare ESP32-S3-AUDIO-Board (ES7210 mics, ES8311 + amp on TCA9555 pin 8, 7 × WS2812 on GPIO 38, BOOT = GPIO 0).
Optional LCD: Waveshare 2inch ST7789V — DIN 9, CLK 4, CS 3, DC 7, RST 6, BL 5 (high = on), VCC 3V3.

Start-up: Wi-Fi (saved · Improv over USB serial from the hub's Install button · access point "Valu Speaker setup",
page at 192.168.4.1, when nothing is saved or the saved network fails for 60 s; the screen shows why it failed)
→ finds the hub (UDP "VALU-SPEAKER?" → 47899) → 6-digit pairing code on the screen and spoken once
(type it in Settings → AI → Voice speakers) → key kept in NVS.
Talk: wake word ("Hey Dash" by default, "Hey Valu", or a built-in ESP-SR one — Settings → Voice speakers) or hold BOOT → POST /api/sat/turn → reply played; LCD shows
heard text, reply, title/value or the weather tile. Hello every 60 s; firmware check every 6 h (OTA, with rollback).
Hold BOOT 10 s: forget Wi-Fi, hub and pairing.

LED ring: cyan breathing = needs Wi-Fi · amber = joining / finding the hub · white breathing = showing the pairing code ·
faint = idle · blue = listening · purple = thinking · green = speaking · orange = updating · red blink = error.

Build + flash this Mac:  `. ~/esp/esp-idf/export.sh && idf.py -p /dev/cu.usbmodem1101 flash monitor`
Release (bump CONFIG_APP_PROJECT_VER in sdkconfig.defaults first): `./make-release.sh`, then commit public/firmware/voice-speaker/.
Pairing-code voice clips: macOS `say -v Samantha` → main/clips/*.pcm (16 kHz mono). Font: tools/mkfont.swift.

Wake words (0.5.0): "Hey Dash" and "Hey Valu" are our own microWakeWord models (main/wake/models/*.tflite, 62 KB each,
TFLite Micro from espressif/esp-tflite-micro, arena 48 KB in PSRAM, 3.6 ms per 30 ms step on the S3), fed the AFE's
cleaned-up audio through the TFLM audio microfrontend (main/wake/tensorflow/…, Apache-2.0; kissfft BSD) with the
training settings. They're listed first in x-wakes; an unset wake word = "Hey Dash". WakeNet is off while one of them is
in use (that frees ~37 KB internal RAM). Cutoffs per Listening level: main/wake/wake.h. How they were trained and
tested: tools/wake-train/README.md. USB test: `VS waketest Hey Dash` (count detections, no conversation; `off` = back
to the hub's choice).
