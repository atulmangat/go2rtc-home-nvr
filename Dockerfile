FROM node:20-slim

# Install FFmpeg (with libx264/libx265 software encoders + NVIDIA NVENC support when GPU is mounted)
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy zero-dependency Node.js services
COPY server/ ./server/
COPY backup/ ./backup/
COPY config/ ./config/
COPY package.json ./

RUN mkdir -p /app/logs /app/recordings /app/go2rtc

ENV NODE_ENV=production \
    PROXY_HOST=0.0.0.0 \
    PROXY_PORT=1985 \
    GO2RTC_HOST=127.0.0.1 \
    GO2RTC_PORT=1984

EXPOSE 1985

CMD ["node", "server/lan-proxy.mjs"]
