#!/usr/bin/env bash
# 发布脚本：版本号单一事实来源是 package.json，构建/推送/改引用全部自动跟随。
#
# 用法：
#   tools/release.sh build              # 构建本地镜像（tag=package.json 版本）
#   tools/release.sh push               # 构建并推送（多架构）
#   tools/release.sh push hkccr.ccs.tencentyun.com/pcicq/ccmanager   # 推到指定仓库
#   tools/release.sh bump patch|minor|major   # 递增版本号并提交
#
# 为什么要有这个：之前版本号在 package.json / docker-compose.yml / 文档里手工同步，
# 改代码时漏改 → 同一个 tag 指向不同内容 → 镜像缓存混乱、无法回滚、无法追溯版本。
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT"

VERSION=$(node -e "console.log(require('./package.json').version)")
IMAGE_NAME=${IMAGE_NAME:-cc-manager}
BUILDER=${BUILDER:-desktop-linux}

blue() { printf '\033[34m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
red() { printf '\033[31m%s\033[0m\n' "$*"; }

cmd_bump() {
  local kind=${1:-patch}
  local new
  new=$(node -e "
    const fs=require('fs');
    const p=JSON.parse(fs.readFileSync('package.json','utf8'));
    const [a,b,c]=p.version.split('.').map(Number);
    const t='$kind';
    const v = t==='major' ? [a+1,0,0] : t==='minor' ? [a,b+1,0] : (c+1===100?[a,b+1,0]:[a,b,c+1]);
    console.log(v.join('.'));
  ")
  node -e "
    const fs=require('fs');
    const p=JSON.parse(fs.readFileSync('package.json','utf8'));
    p.version='$new';
    fs.writeFileSync('package.json', JSON.stringify(p,null,2)+'\n');
  "
  sync_version_refs "$new"
  green "版本号已更新：$VERSION → $new"
  blue "记得提交：git add -A && git commit -m 'chore: 版本号 $new' && git push"
}

# 把 package.json 里的版本号同步到其他引用点
sync_version_refs() {
  local v=$1
  # docker-compose.yml 的 image tag
  if [ -f docker-compose.yml ]; then
    node -e "
      const fs=require('fs');
      let s=fs.readFileSync('docker-compose.yml','utf8');
      s=s.replace(/image:\s*cc-manager:[\d.]+/, 'image: cc-manager:$v');
      fs.writeFileSync('docker-compose.yml', s);
    "
  fi
  # index.html 的静态资源版本参数（发版后自动破缓存，避免用户拿到旧 css/js）
  if [ -f public/index.html ]; then
    node -e "
      const fs=require('fs');
      let s=fs.readFileSync('public/index.html','utf8');
      s=s.replace(/\/styles\.css\?v=[\d.]+/, '/styles.css?v=$v')
         .replace(/\/app\.js\?v=[\d.]+/, '/app.js?v=$v');
      fs.writeFileSync('public/index.html', s);
    "
  fi
  # 文档：覆盖镜像 tag、tar 文件名、health 输出里的版本号、标签说明
  for f in README.md DEPLOY-1PANEL.md DEPLOY-CHECKLIST.md DEPLOY-SYNOLOGY.md; do
    [ -f "$f" ] || continue
    node -e "
      const fs=require('fs');
      let s=fs.readFileSync('$f','utf8');
      const V='$v';
      s=s.replace(/cc-manager:1\.\d+\.\d+/g, 'cc-manager:' + V)
         .replace(/ccmanager:1\.\d+\.\d+/g, 'ccmanager:' + V)
         .replace(/cc-manager-1\.\d+\.\d+/g, 'cc-manager-' + V)
         .replace(/\"version\":\"1\.\d+\.\d+\"/g, '\"version\":\"' + V + '\"')
         .replace(/标签 \`1\.\d+\.\d+\`/g, '标签 \`' + V + '\`')
         .replace(/代码版本：\`[^\`]+\`/g, '代码版本：\`' + V + '\`');
      fs.writeFileSync('$f', s);
    "
  done
}

cmd_build() {
  blue "构建 ${IMAGE_NAME}:${VERSION}（单架构，载入本地）"
  docker buildx build --builder "$BUILDER" --platform linux/amd64 --load \
    -t "$IMAGE_NAME:$VERSION" .
  green "完成：$IMAGE_NAME:$VERSION"
}

cmd_push() {
  local repo=${1:-}
  local target
  if [ -n "$repo" ]; then
    target="$repo:$VERSION"
  else
    target="$IMAGE_NAME:$VERSION"
  fi
  blue "构建并推送多架构（linux/amd64 + linux/arm64）→ $target"
  docker buildx build --builder "$BUILDER" --platform linux/amd64,linux/arm64 --push -t "$target" .
  green "完成：$target"
  blue "验证：docker buildx imagetools inspect $target"
}

case "${1:-build}" in
  build) cmd_build ;;
  push)  cmd_push "${2:-}" ;;
  bump)  cmd_bump "${2:-patch}" ;;
  *) red "未知命令：$1"; sed -n '2,12p' "$0"; exit 1 ;;
esac
