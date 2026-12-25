FROM node:24-slim
WORKDIR /app
COPY package.json server.js server.ts ./
COPY lib ./lib
COPY public ./public
RUN mkdir /data && chown node:node /data
ENV PORT=8080 DATA_DIR=/data TRUST_PROXY=1
USER node
VOLUME /data
EXPOSE 8080
CMD ["node", "server.js"]
