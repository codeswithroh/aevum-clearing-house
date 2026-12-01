# ACH node + dashboard. Needs a deployment file: mount .ach/ (created by `pnpm setup:<network>`).
FROM node:22-slim
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build
ENV ACH_NETWORK=aevum PORT=8787 HOST=0.0.0.0
EXPOSE 8787
CMD ["pnpm", "node:start"]
