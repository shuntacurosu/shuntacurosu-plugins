# Test server: relay hub + web console. node-pty needs python/make/g++ to build, so use the full image.
FROM node:22-bookworm

# docker CLI to attach to each session container's tmux (compose mounts the socket)
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker

# Same layout as the repository: index.js reads ../../server/hub.js
WORKDIR /app/dev/console
COPY package.json ./
RUN npm install --omit=dev
COPY . .
COPY --from=hubsrc hub.js package.json /app/server/

ENV PORT=8080
EXPOSE 8080
CMD ["node", "index.js"]
