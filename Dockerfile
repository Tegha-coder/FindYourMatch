FROM node:20-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production \
    PORT=7860 \
    DATA_DIR=/data \
    UPLOADS_DIR=/data/uploads

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

RUN mkdir -p /data /data/uploads /app/uploads \
    && chmod -R 0777 /data /app/uploads

EXPOSE 7860

CMD ["node", "app.js"]
