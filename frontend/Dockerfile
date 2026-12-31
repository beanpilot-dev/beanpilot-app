FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

COPY index.html tsconfig.json vite.config.ts ./
COPY --chmod=644 public/icon.svg ./public/icon.svg
COPY src/ ./src/
ARG VITE_API_BASE=/api
ENV VITE_API_BASE=$VITE_API_BASE
RUN npm run build

FROM nginx:alpine
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY nginx-snippets/beanpilot-proxy.conf /etc/nginx/snippets/beanpilot-proxy.conf
COPY --chmod=755 scripts/nginx-app-host.sh /docker-entrypoint.d/15-app-host.sh
EXPOSE 80
