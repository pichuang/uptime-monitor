FROM node:22.22-alpine

WORKDIR /app
COPY server.mjs ./
COPY lib/ ./lib/
COPY public/ ./public/

ENV GATUS_URL=http://gatus:8080 PORT=8080
USER 65534:65534
EXPOSE 8080
CMD ["node", "server.mjs"]
