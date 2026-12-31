FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build -- --declaration false --sourceMap false

FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist/
COPY drizzle/ ./drizzle/
COPY src/email-templates/ ./dist/email-templates/
COPY --chmod=0555 install/beanpilot /usr/local/bin/beanpilot
COPY --chmod=0444 install/bootstrap.mjs ./bootstrap.mjs
COPY --chmod=0444 install/connect.mjs ./dist/services/connect.mjs

ENV NODE_ENV=production
EXPOSE 9000
CMD ["node", "dist/index.js"]
