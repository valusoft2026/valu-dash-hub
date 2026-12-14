# Valu Dash hub — runs like Home Assistant / Homebridge.
FROM node:22-bookworm-slim
LABEL org.opencontainers.image.title="Valu Dash" \
      org.opencontainers.image.description="Home hub for Alexa devices, Fire TVs, routines, broadcasts, Ring and other cameras, 24/7 recording and on-hub AI" \
      org.opencontainers.image.source="https://github.com/valusoft2026/valu-dash-hub"
ARG TARGETARCH
ARG G2R_VERSION=latest
# rclone copies recordings to OneDrive / iCloud Drive / Google Drive / Dropbox / Box;
# ffmpeg records and exports video; go2rtc serves live video; YOLOX-tiny (Apache-2.0) is the detection model.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core tzdata ca-certificates wget unzip adb openssh-client \
 && rm -rf /var/lib/apt/lists/* \
 && ARCH="${TARGETARCH:-$(dpkg --print-architecture)}" \
 && if [ "$G2R_VERSION" = "latest" ]; then U="https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_linux_${ARCH}"; \
    else U="https://github.com/AlexxIT/go2rtc/releases/download/v${G2R_VERSION}/go2rtc_linux_${ARCH}"; fi \
 && wget -qO /usr/local/bin/go2rtc "$U" && chmod 755 /usr/local/bin/go2rtc \
 && wget -qO /tmp/rclone.zip "https://downloads.rclone.org/rclone-current-linux-${ARCH}.zip" \
 && unzip -q /tmp/rclone.zip -d /tmp/rc && install -m 755 /tmp/rc/rclone-*/rclone /usr/local/bin/rclone && rm -rf /tmp/rclone.zip /tmp/rc \
 && mkdir -p /app/models \
 && wget -qO /app/models/yolox_tiny.onnx https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_tiny.onnx
WORKDIR /app
COPY package.json ./
RUN ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server ./server
COPY public ./public
ENV NODE_ENV=production VALU_DATA=/data PORT=47823 VALU_LOGIN_PORT=47824 VALU_WEBRTC_PORT=47825 \
    G2R_BIN=/usr/local/bin/go2rtc FFMPEG=ffmpeg VALU_MODEL=/app/models/yolox_tiny.onnx
VOLUME /data
EXPOSE 47823 47825/tcp 47825/udp
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD wget -qO- http://127.0.0.1:${PORT}/api/health >/dev/null || exit 1
# boot.js runs the newest hub code: the copy in this image, or a newer one installed from Settings → Updates (kept in /data/app)
CMD ["node", "server/boot.js"]
