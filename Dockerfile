# CC-Manager Docker 版 — 单阶段构建，零 npm 依赖
#
# 基础镜像可通过 --build-arg BASE_IMAGE=... 覆盖（默认走 Docker Hub 官方源）。
# 用途：国内/受限网络拉不动 Docker Hub 时，把 node:24-alpine 同步到自己的镜像仓库，
# 构建时指定即可，无需改本文件：
#   docker compose build --build-arg BASE_IMAGE=<你的仓库>/node:24-alpine
# 或在 docker-compose.yml 的 build 段里加：
#   build:
#     args:
#       BASE_IMAGE: <你的仓库>/node:24-alpine
ARG BASE_IMAGE=node:24-alpine
FROM ${BASE_IMAGE}

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data

# 仅拷贝运行所需文件（无 node_modules，零依赖）
COPY package.json ./
COPY server ./server
COPY public ./public

# 数据目录（配合卷持久化），降权运行
RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server/index.js"]
