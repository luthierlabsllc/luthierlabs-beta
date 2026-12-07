FROM node:22-alpine
WORKDIR /app
COPY fly-server ./fly-server
COPY .fly-stage/public ./public
EXPOSE 8080
CMD ["node", "fly-server/server.js"]
