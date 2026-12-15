# Copyright 2026, Command Line Inc.
# SPDX-License-Identifier: Apache-2.0

# Mirrors the `task package` pipeline for Windows without requiring Task.
# Requires zig on PATH for CGO cross-compiling wavesrv.
# Signing is driven by env vars read by electron-builder.config.cjs:
# SM_CODE_SIGNING_CERT_SHA1_HASH enables signtool, and CSC_LINK / CSC_KEY_PASSWORD
# point at the DigiCert KeyLocker client cert (same as CI in build-helper.yml).
# Extra arguments are forwarded to electron-builder, e.g. `--x64`.

[CmdletBinding()]
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ElectronArgs = @()
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

function Assert-Command([string]$Name) {
    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
        throw "缺少依赖命令: $Name"
    }
}

function Assert-Exit {
    if ($LASTEXITCODE -ne 0) {
        throw "命令执行失败，退出码 $LASTEXITCODE"
    }
}

function Write-Step([string]$Message) {
    Write-Host ""
    Write-Host "==> $Message"
}

foreach ($cmd in @("node", "npm", "npx", "go", "zig")) {
    Assert-Command $cmd
}

$Version = (node version.cjs).Trim()
Assert-Exit
$BuildTime = Get-Date -Format "yyyyMMddHHmm"
Write-Host "Wave 版本: $Version  构建时间: $BuildTime"

if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") {
    $HostGoArch = "arm64"
    $HostOutArch = "arm64"
    $ZigTarget = "aarch64-windows-gnu"
} else {
    $HostGoArch = "amd64"
    $HostOutArch = "x64"
    $ZigTarget = "x86_64-windows-gnu"
}

Write-Step "清理 dist 目录"
Remove-Item -Recurse -Force dist -ErrorAction SilentlyContinue

Write-Step "安装 npm 依赖"
npm install
Assert-Exit

Write-Step "生成配置 schema"
$env:CGO_ENABLED = "0"
go run cmd/generateschema/main-generateschema.go
Assert-Exit
New-Item -ItemType Directory -Force -Path dist/bin | Out-Null
Copy-Item -Recurse -Force -Path schema -Destination dist/schema

Write-Step "生成 TypeScript / Go 绑定"
go run cmd/generatets/main-generatets.go
Assert-Exit
go run cmd/generatego/main-generatego.go
Assert-Exit

Write-Step "编译 wavesrv ($HostOutArch)"
$env:CGO_ENABLED = "1"
$env:GOOS = "windows"
$env:GOARCH = $HostGoArch
$env:CC = "zig cc -target $ZigTarget"
go build -tags "osusergo,sqlite_omit_load_extension" `
    -ldflags "-X main.BuildTime=$BuildTime -X main.WaveVersion=$Version" `
    -o "dist/bin/wavesrv.$HostOutArch.exe" cmd/server/main-server.go
Assert-Exit
Remove-Item Env:CC -ErrorAction SilentlyContinue

function Build-Wsh([string]$GoOs, [string]$GoArch) {
    $ArchName = $GoArch
    if ($GoArch -eq "amd64") {
        $ArchName = "x64"
    }
    $Ext = ""
    if ($GoOs -eq "windows") {
        $Ext = ".exe"
    }
    $env:CGO_ENABLED = "0"
    $env:GOOS = $GoOs
    $env:GOARCH = $GoArch
    go build -ldflags "-s -w -X main.BuildTime=$BuildTime -X main.WaveVersion=$Version" `
        -o "dist/bin/wsh-$Version-$GoOs.$ArchName$Ext" cmd/wsh/main-wsh.go
    Assert-Exit
}

Write-Step "编译 wsh (全平台)"
Build-Wsh darwin arm64
Build-Wsh darwin amd64
Build-Wsh linux arm64
Build-Wsh linux amd64
Build-Wsh linux mips
Build-Wsh linux mips64
Build-Wsh windows amd64
Build-Wsh windows arm64

Remove-Item Env:GOOS -ErrorAction SilentlyContinue
Remove-Item Env:GOARCH -ErrorAction SilentlyContinue
Remove-Item Env:CGO_ENABLED -ErrorAction SilentlyContinue

Write-Step "构建 tsunami 前端与 scaffold"
Push-Location tsunami/frontend
if (-not (Test-Path node_modules)) {
    npm install
    Assert-Exit
}
npm run build
Assert-Exit
Remove-Item -Recurse -Force scaffold -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path scaffold | Out-Null
Copy-Item -Path ../templates/package.json.tmpl -Destination scaffold/package.json
Push-Location scaffold
npm install
Assert-Exit
Pop-Location
Move-Item -Path scaffold/node_modules -Destination scaffold/nm
Copy-Item -Recurse -Force -Path dist -Destination scaffold/
New-Item -ItemType Directory -Force -Path scaffold/dist/tw | Out-Null
Copy-Item -Path '../templates/*.go.tmpl' -Destination scaffold/
Copy-Item -Path ../templates/tailwind.css -Destination scaffold/
Copy-Item -Path ../templates/gitignore.tmpl -Destination scaffold/.gitignore
Copy-Item -Path 'src/element/*.tsx' -Destination scaffold/dist/tw/
Copy-Item -Path '../ui/*.go' -Destination scaffold/dist/tw/
Copy-Item -Path ../engine/errcomponent.go -Destination scaffold/dist/tw/
Pop-Location

Copy-Item -Recurse -Force -Path tsunami/frontend/scaffold -Destination dist/tsunamiscaffold
Copy-Item -Path tsunami/templates/empty-gomod.tmpl -Destination dist/tsunamiscaffold/go.mod

Write-Step "构建 Electron 前端 (production)"
npm run build:prod
Assert-Exit

Write-Step "打包 Windows 应用"
& npx electron-builder -c electron-builder.config.cjs -p never --win @ElectronArgs
Assert-Exit

Write-Step "打包完成，产物位于 make/"
$Artifacts = Get-ChildItem -Path make -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Extension -in ".exe", ".msi", ".zip" }
if ($Artifacts) {
    $Artifacts | Format-Table Name, @{ Label = "Size(MB)"; Expression = { [math]::Round($_.Length / 1MB, 1) } } -AutoSize
} else {
    Write-Host "未找到 exe/msi/zip 产物，请检查上方 electron-builder 输出"
}
