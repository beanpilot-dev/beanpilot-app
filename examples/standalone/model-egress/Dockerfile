FROM node:22-alpine
COPY --chmod=0444 connect.mjs /connect.mjs
USER node
CMD ["node", "/connect.mjs"]
