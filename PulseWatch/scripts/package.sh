#!/usr/bin/env sh
# Creates dist-package/pulsewatch-src.tar.gz — copy it to any Docker host, untar, `docker compose up -d --build`.
set -e
cd "$(dirname "$0")/.."
mkdir -p dist-package
tar --exclude=node_modules --exclude=web/dist --exclude=data --exclude=dist-package --exclude=.env \
    --exclude='*.zip' --exclude='*.csv' -czf dist-package/pulsewatch-src.tar.gz \
    Dockerfile docker-compose.yml .dockerignore .env.example package.json package-lock.json tsconfig.json README.md \
    server web seed agent docs scripts docker
echo "→ dist-package/pulsewatch-src.tar.gz"
