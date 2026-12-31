FROM node:22-alpine
COPY --chmod=0444 connect.mjs /connect.mjs
COPY --chmod=0444 model-providers.json /model-providers.json
USER node
CMD ["node", "/connect.mjs"]
