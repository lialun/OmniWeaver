FROM node:24-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json LICENSE ./
COPY packages ./packages
COPY apps/web ./apps/web
COPY apps/server/package.json ./apps/server/package.json

# The web build has no operator Skills or server runtime scripts to initialize.
RUN npm ci --ignore-scripts
RUN npm run build --workspace @omniweaver/web

FROM nginx:1.27-alpine
ENV NGINX_ENVSUBST_FILTER="^(API_TOKEN|OMNIWEAVER_WEB_HOSTS)$"
COPY apps/web/15-workbench-hosts.envsh /docker-entrypoint.d/15-workbench-hosts.envsh
RUN chmod 755 /docker-entrypoint.d/15-workbench-hosts.envsh
COPY apps/web/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
COPY --from=build /app/LICENSE /usr/share/nginx/html/LICENSE
