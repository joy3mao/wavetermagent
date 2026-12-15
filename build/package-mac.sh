#!/usr/bin/env bash
# Copyright 2026, Command Line Inc.
# SPDX-License-Identifier: Apache-2.0

# Mirrors the `task package` pipeline for macOS without requiring Task.
# Signing/notarization is driven by env vars read by electron-builder
# (CSC_LINK, CSC_KEY_PASSWORD, APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID).
# Extra arguments are forwarded to electron-builder, e.g. `--arm64`.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

if [ "$(uname -s)" != "Darwin" ]; then
    echo "此脚本只能在 macOS 上运行" >&2
    exit 1
fi

for cmd in node npm npx go; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        echo "缺少依赖命令: $cmd" >&2
        exit 1
    fi
done

step() {
    echo ""
    echo "==> $1"
}

VERSION="$(node version.cjs)"
BUILD_TIME="$(date +'%Y%m%d%H%M')"
echo "Wave 版本: $VERSION  构建时间: $BUILD_TIME"

step "清理 dist 目录"
rm -rf dist

step "安装 npm 依赖"
npm install

step "生成配置 schema"
go run cmd/generateschema/main-generateschema.go
mkdir -p dist
cp -r schema dist/schema

step "生成 TypeScript / Go 绑定"
go run cmd/generatets/main-generatets.go
go run cmd/generatego/main-generatego.go

build_server() {
    CGO_ENABLED=1 GOARCH="$1" go build \
        -tags "osusergo,sqlite_omit_load_extension" \
        -ldflags "-X main.BuildTime=$BUILD_TIME -X main.WaveVersion=$VERSION" \
        -o "dist/bin/wavesrv.$2" cmd/server/main-server.go
}

build_wsh() {
    local goos="$1"
    local goarch="$2"
    local arch_name="$goarch"
    local ext=""
    if [ "$goarch" = "amd64" ]; then
        arch_name="x64"
    fi
    if [ "$goos" = "windows" ]; then
        ext=".exe"
    fi
    CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build \
        -ldflags="-s -w -X main.BuildTime=$BUILD_TIME -X main.WaveVersion=$VERSION" \
        -o "dist/bin/wsh-$VERSION-$goos.$arch_name$ext" cmd/wsh/main-wsh.go
}

step "编译 wavesrv (arm64 / x64)"
mkdir -p dist/bin
build_server arm64 arm64
build_server amd64 x64

step "编译 wsh (全平台)"
build_wsh darwin arm64
build_wsh darwin amd64
build_wsh linux arm64
build_wsh linux amd64
build_wsh linux mips
build_wsh linux mips64
build_wsh windows amd64
build_wsh windows arm64

step "构建 tsunami 前端与 scaffold"
if [ ! -d tsunami/frontend/node_modules ]; then
    (cd tsunami/frontend && npm install)
fi
(cd tsunami/frontend && npm run build)
(
    cd tsunami/frontend
    rm -rf scaffold
    mkdir -p scaffold
    cp ../templates/package.json.tmpl scaffold/package.json
    (cd scaffold && npm install)
    mv scaffold/node_modules scaffold/nm
    cp -r dist scaffold/
    mkdir -p scaffold/dist/tw
    cp ../templates/*.go.tmpl scaffold/
    cp ../templates/tailwind.css scaffold/
    cp ../templates/gitignore.tmpl scaffold/.gitignore
    cp src/element/*.tsx scaffold/dist/tw/
    cp ../ui/*.go scaffold/dist/tw/
    cp ../engine/errcomponent.go scaffold/dist/tw/
)
cp -r tsunami/frontend/scaffold dist/tsunamiscaffold
cp tsunami/templates/empty-gomod.tmpl dist/tsunamiscaffold/go.mod

step "构建 Electron 前端 (production)"
npm run build:prod

step "打包 macOS 应用"
npx electron-builder -c electron-builder.config.cjs -p never --mac "$@"

step "打包完成，产物位于 make/"
ls -lh make/*.dmg make/*.zip 2>/dev/null || echo "未找到 dmg/zip 产物，请检查上方 electron-builder 输出"
