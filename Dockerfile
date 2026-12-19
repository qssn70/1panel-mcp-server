# 两个阶段都按目标架构运行，避免把宿主机的原生依赖复制到另一架构。
FROM node:22-alpine AS build
WORKDIR /app
ENV CI=true
RUN npm install -g pnpm@11.7.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src/ ./src/
RUN pnpm build && pnpm prune --prod

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production ONEPANEL_MCP_HOST=0.0.0.0 ONEPANEL_MCP_CONFIG=/etc/1panel-mcp/config.yaml
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules/ ./node_modules/
COPY --from=build /app/dist/ ./dist/
COPY specs/ ./specs/
RUN mkdir -p /app/logs && chown node:node /app/logs
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "dist/healthcheck.js"]
ENTRYPOINT ["node", "dist/index.js"]
CMD ["--transport", "http"]
