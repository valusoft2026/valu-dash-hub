#!/bin/zsh
# Build the voice speaker and put a release where the hub serves it: public/firmware/voice-speaker/
#   manifest.json   — ESP Web Tools (the hub's "Install the speaker program" button) + GET /api/sat/firmware (updates)
#   boot-<v>.bin            0x0       bootloader + partition table + otadata (merged)
#   valu-speaker-app-<v>.bin 0x20000  the program — also what speakers download to update themselves
#   speech-models-<v>.bin   0x620000  wake word + voice activity models
# Version: CONFIG_APP_PROJECT_VER in sdkconfig.defaults (bump it for every release). Commit the folder afterwards.
set -e
cd "${0:A:h}"
V=$(sed -n 's/^CONFIG_APP_PROJECT_VER="\(.*\)"/\1/p' sdkconfig.defaults)
[[ -n "$V" ]] || { echo "no CONFIG_APP_PROJECT_VER in sdkconfig.defaults"; exit 1; }
source ~/esp/esp-idf/export.sh > /dev/null 2>&1
[[ -f sdkconfig ]] && grep -q "CONFIG_APP_PROJECT_VER=\"$V\"" sdkconfig || { rm -f sdkconfig; idf.py set-target esp32s3 > /dev/null; }
idf.py build > build/release-build.log 2>&1 || { tail -30 build/release-build.log; exit 1; }
OUT=../../public/firmware/voice-speaker
mkdir -p $OUT
rm -f $OUT/*.bin(N)
B=build
esptool.py --chip esp32s3 merge_bin -o $OUT/boot-$V.bin --flash_mode dio --flash_freq 80m --flash_size 16MB \
  0x0 $B/bootloader/bootloader.bin 0x8000 $B/partition_table/partition-table.bin 0xf000 $B/ota_data_initial.bin > /dev/null
cp $B/voice_speaker.bin $OUT/valu-speaker-app-$V.bin
cp $B/srmodels/srmodels.bin $OUT/speech-models-$V.bin
# the copy for the public repo (tools/publish-hub.sh): the same program without Daniel's hub address as the fallback
sed 's|^CONFIG_VS_FALLBACK_HUB=.*|CONFIG_VS_FALLBACK_HUB=""|' sdkconfig > build/sdkconfig.public
idf.py -B build/public -D SDKCONFIG=build/sdkconfig.public build > build/public-build.log 2>&1 || { tail -30 build/public-build.log; exit 1; }
H=$(sed -n 's|^CONFIG_VS_FALLBACK_HUB="https*://\(.*\)"|\1|p' sdkconfig)
[[ -n "$H" ]] && grep -qaF "$H" build/public/voice_speaker.bin && { echo "the public build still has the hub address"; exit 1; }
mkdir -p ../../tools/public-firmware && rm -f ../../tools/public-firmware/*.bin(N) && cp build/public/voice_speaker.bin ../../tools/public-firmware/valu-speaker-app-$V.bin
cat > $OUT/manifest.json <<J
{
  "name": "Valu Dash voice speaker",
  "version": "$V",
  "new_install_prompt_erase": true,
  "new_install_improv_wait_time": 20,
  "builds": [
    {
      "chipFamily": "ESP32-S3",
      "improv": true,
      "parts": [
        { "path": "boot-$V.bin", "offset": 0 },
        { "path": "valu-speaker-app-$V.bin", "offset": 131072 },
        { "path": "speech-models-$V.bin", "offset": 6422528 }
      ]
    }
  ]
}
J
ls -la $OUT
echo "release $V ready in public/firmware/voice-speaker — commit it"
