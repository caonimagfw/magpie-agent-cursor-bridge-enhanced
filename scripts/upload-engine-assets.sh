#!/bin/bash
# Upload the five native engines as GitHub Release assets. The plugin repository
# no longer commits them; integrity.json records the asset name and the release
# each platform belongs to, and setup downloads the one matching this machine.
#
# Usage: scripts/upload-engine-assets.sh [vX.Y.Z]
# Dry run (no network, no token): DRY_RUN=1 scripts/upload-engine-assets.sh vX.Y.Z
# Draft release: RELEASE_ID=<id> scripts/upload-engine-assets.sh vX.Y.Z
# Token: GITHUB_TOKEN_kingchen95272025 (preferred) or GITHUB_TOKEN.
set -euo pipefail
bridge_package="$(cd -- "$(dirname -- "$0")/.." && pwd)"
tag="${1:-}"
if [ -z "$tag" ]; then
  version="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["version"])' "$bridge_package/package.json")"
  tag="v$version"
fi
work="$(mktemp -d "${TMPDIR:-/tmp}/engine-assets.XXXXXX")"
trap 'rm -rf -- "$work"' EXIT
# Build the upload plan locally first: this verifies that every asset named by
# integrity.json exists and matches its pinned SHA-256 before any network call.
# An asset name ending in .gz is uploaded gzip-compressed; the pinned digest
# still covers the plain executable inside the archive.
python3 - "$bridge_package" "$tag" "$work" <<'PY' > "$work/plan.tsv"
import gzip,hashlib,json,pathlib,sys
package=pathlib.Path(sys.argv[1]);tag=sys.argv[2];work=pathlib.Path(sys.argv[3])
integrity=json.loads((package/'integrity.json').read_text())
paths={
    'darwin-arm64':'bin/cursor-magpie-bridge',
    'darwin-x64':'bin/darwin-x64/cursor-magpie-bridge',
    'linux-x64':'bin/linux-x64/cursor-magpie-bridge',
    'linux-arm64':'bin/linux-arm64/cursor-magpie-bridge',
    'win32-x64':'bin/win32-x64/cursor-magpie-bridge.exe',
}
files=integrity.get('engineAssets',{}).get('files',{})
upload_root=work/'upload'
upload_root.mkdir(exist_ok=True)
for key,entry in files.items():
    if entry.get('release')!=tag:
        continue
    name=entry.get('name') or f"cursor-magpie-bridge-{integrity.get('engineVersion')}-{key}"
    local=package/paths.get(key,'')
    expected=integrity.get('platforms',{}).get(key) or (integrity.get('engine') if key=='darwin-arm64' else None)
    if not local or not local.is_file():
        raise SystemExit(f'{key}: 缺少本地引擎 {local}')
    data=local.read_bytes()
    actual=hashlib.sha256(data).hexdigest()
    if not expected or actual!=expected:
        raise SystemExit(f'{key}: {local} 的 SHA-256 与 integrity.json 不一致')
    upload=local
    if name.endswith('.gz'):
        upload=upload_root/name
        upload.write_bytes(gzip.compress(data,compresslevel=9,mtime=0))
    sizes=f'{len(data)/1e6:.1f}MB -> {upload.stat().st_size/1e6:.1f}MB'
    print('\t'.join([key,name,str(upload),sizes]))
PY
if [ ! -s "$work/plan.tsv" ]; then
  echo "$tag 没有需要上传的引擎资产（integrity.json 指向了其他 Release）。"
  exit 0
fi
if [ "${DRY_RUN:-}" = "1" ]; then
  echo "DRY RUN：将上传以下资产到 $tag"
  cut -f1,2,4 "$work/plan.tsv"
  exit 0
fi
token="${GITHUB_TOKEN_kingchen95272025:-${GITHUB_TOKEN:-}}"
if [ -z "$token" ]; then
  echo '缺少 GitHub 令牌：请设置 GITHUB_TOKEN_kingchen95272025 或 GITHUB_TOKEN。' >&2
  exit 1
fi
repo="$(python3 - "$bridge_package/package.json" <<'PY'
import json,re,sys
url=json.load(open(sys.argv[1])).get('repository',{}).get('url','')
match=re.search(r'github\.com[/:]([^/]+)/([^/.]+)',url)
print(f'{match.group(1)}/{match.group(2)}' if match else 'kingchen95272025/magpie-agent-cursor-bridge-enhanced')
PY
)"
api="https://api.github.com/repos/$repo"
curl_json() {
  curl -fsSL \
    -H "Authorization: Bearer $token" \
    -H 'Accept: application/vnd.github+json' \
    -H 'X-GitHub-Api-Version: 2022-11-28' \
    "$@"
}
# A draft release is invisible to the tag lookup endpoint, but its id accepts
# uploads. Publishing after the upload creates the tag, so no user can install
# a tag whose engine assets are still missing.
if [ -n "${RELEASE_ID:-}" ]; then
  release_id="$RELEASE_ID"
else
  release_id="$(curl_json "$api/releases/tags/$tag" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')" || {
    echo "找不到 $tag 对应的 Release；请先创建 Release 再上传资产。" >&2
    exit 1
  }
fi
curl_json "$api/releases/$release_id/assets?per_page=100" > "$work/assets.json"
while IFS=$'\t' read -r key name upload _sizes; do
  existing_id="$(python3 - "$work/assets.json" "$name" <<'PY'
import json,sys
assets=json.load(open(sys.argv[1]))
print(next((a.get('id') for a in assets if a.get('name')==sys.argv[2]),''))
PY
)"
  if [ -n "$existing_id" ]; then
    echo "删除同名旧资产：${name}（${existing_id}）"
    curl_json -X DELETE "$api/releases/assets/$existing_id" >/dev/null
  fi
  echo "上传 $key -> $name"
  curl -fsSL --retry 3 \
    -X POST \
    -H "Authorization: Bearer $token" \
    -H 'Accept: application/vnd.github+json' \
    -H 'Content-Type: application/octet-stream' \
    --data-binary @"$upload" \
    "https://uploads.github.com/repos/$repo/releases/$release_id/assets?name=$name" >/dev/null
  echo "完成 $name"
done < "$work/plan.tsv"
echo "全部资产已上传到 ${tag}。"
