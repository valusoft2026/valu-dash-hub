idf_component_register(
    SRCS "app_main.c" "cfg.c" "wifi.c" "hub.c" "leds.c" "voice.c" "lcd.c" "lcd_draw.c" "board/bsp_board.c" "board/tca9555_driver.c"
         "wake/wake.cc"
         "wake/tensorflow/lite/experimental/microfrontend/lib/kiss_fft_int16.cc" "wake/tensorflow/lite/experimental/microfrontend/lib/fft.cc"
         "wake/tensorflow/lite/experimental/microfrontend/lib/fft_util.cc" "wake/tensorflow/lite/experimental/microfrontend/lib/filterbank.c"
         "wake/tensorflow/lite/experimental/microfrontend/lib/filterbank_util.c" "wake/tensorflow/lite/experimental/microfrontend/lib/frontend.c"
         "wake/tensorflow/lite/experimental/microfrontend/lib/frontend_util.c" "wake/tensorflow/lite/experimental/microfrontend/lib/log_lut.c"
         "wake/tensorflow/lite/experimental/microfrontend/lib/log_scale.c" "wake/tensorflow/lite/experimental/microfrontend/lib/log_scale_util.c"
         "wake/tensorflow/lite/experimental/microfrontend/lib/noise_reduction.c" "wake/tensorflow/lite/experimental/microfrontend/lib/noise_reduction_util.c"
         "wake/tensorflow/lite/experimental/microfrontend/lib/pcan_gain_control.c" "wake/tensorflow/lite/experimental/microfrontend/lib/pcan_gain_control_util.c"
         "wake/tensorflow/lite/experimental/microfrontend/lib/window.c" "wake/tensorflow/lite/experimental/microfrontend/lib/window_util.c"
    INCLUDE_DIRS "." "board" "wake" "wake/kissfft"
    REQUIRES mbedtls esp_wifi esp_netif nvs_flash esp_http_client esp_http_server json driver esp_lcd esp_timer fatfs sdmmc app_update esp_driver_usb_serial_jtag lwip
    EMBED_FILES "clips/intro.pcm" "clips/d0.pcm" "clips/d1.pcm" "clips/d2.pcm" "clips/d3.pcm" "clips/d4.pcm" "clips/d5.pcm" "clips/d6.pcm" "clips/d7.pcm" "clips/d8.pcm" "clips/d9.pcm" "wake/models/hey_dash.tflite" "wake/models/hey_valu.tflite"
)
