# True World – Spielserver (Konten, Spielstände) + Startseite und Spiel
FROM node:24-alpine
WORKDIR /app
COPY site/ /app/site/
ENV NODE_ENV=production \
    PORT=80 \
    DATA_DIR=/data \
    SITE_DIR=/app/site
EXPOSE 80
CMD ["node", "--disable-warning=ExperimentalWarning", "/app/site/_server/server.js"]
