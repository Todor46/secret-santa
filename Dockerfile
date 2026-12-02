FROM node:22-alpine
WORKDIR /app
COPY server.js ./
COPY public ./public
ENV NODE_NO_WARNINGS=1 DATA_DIR=/data PORT=3000
RUN mkdir -p /data
EXPOSE 3000
CMD ["node", "server.js"]