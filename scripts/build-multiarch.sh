#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
用法：scripts/build-multiarch.sh [--tag 镜像名:标签] [--push | --load]
  --tag   指定镜像名和标签，默认 1panel-mcp-server:local
  --push  构建 linux/amd64 和 linux/arm64 并推送多架构清单，需显式指定 --tag 并提前登录仓库
  --load  仅构建当前 Docker 引擎对应的单一架构，载入本地镜像库
  --help  显示帮助
默认构建两个架构，输出到仓库根目录的 1panel-mcp-server.oci.tar，不推送。
多架构构建需要支持两个平台及 OCI 导出的 Buildx 构建器，可用 docker buildx inspect --bootstrap 检查。
示例：
  docker buildx create --driver docker-container --use --bootstrap
  scripts/build-multiarch.sh --tag registry.example.com/team/1panel-mcp:0.1.0 --push
  scripts/build-multiarch.sh --tag 1panel-mcp-server:local --load
HELP
}

fail() {
  printf '错误：%s\n' "$1" >&2
  exit 2
}

tag=''
mode=''
while (($#)); do
  case "$1" in
    --tag)
      [[ -n ${2:-} && $2 != -* ]] || fail '--tag 后需提供镜像名和标签'
      tag=$2
      shift 2 ;;
    --push|--load)
      [[ -z $mode ]] || fail '--push 和 --load 只能选择一次'
      mode=$1
      shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "未知选项 $1，请使用 --help 查看用法" ;;
  esac
done

[[ $mode != --push || -n $tag ]] || fail '推送时请用 --tag 指定目标仓库和标签'
command -v docker >/dev/null || fail '请先安装 Docker 和 Buildx'
docker buildx version >/dev/null || fail '无法使用 Docker Buildx'
cd "$(dirname "${BASH_SOURCE[0]}")/.."
platforms=linux/amd64,linux/arm64
case "$mode" in
  --push) output=(--push) ;;
  --load)
    case "$(docker version --format '{{.Server.Arch}}')" in
      amd64|x86_64) platforms=linux/amd64 ;;
      arm64|aarch64) platforms=linux/arm64 ;;
      *) fail '本地加载仅支持 amd64 或 arm64 引擎' ;;
    esac
    output=(--load) ;;
  *) output=(--output type=oci,dest=1panel-mcp-server.oci.tar) ;;
esac
exec docker buildx build --platform "$platforms" --tag "${tag:-1panel-mcp-server:local}" "${output[@]}" .
