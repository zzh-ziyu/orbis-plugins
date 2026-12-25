#!/usr/bin/env python3
"""Build dist/<plugin-id>.zip for every plugins/*/ and the subscription index.json.

Add a future plugin by dropping plugins/<name>/{manifest.json,index.js} in,
then run: python3 scripts/build_index.py
Commit plugins/, dist/ and index.json together.
"""
import hashlib
import json
import os
from datetime import datetime, timezone
import zipfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
BASE_URL = "https://raw.githubusercontent.com/zzh-ziyu/orbis-plugins/main/"
INDEX_NAME = "Zhang 的 Orbis 插件"
INDEX_DESCRIPTION = "个人 Orbis 连接器订阅目录。插件只提供连接逻辑，不含书籍与令牌；私有书库仍保持私有。"


def build_zip(plugin_dir: str, out_path: str) -> bytes:
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as archive:
        for name in ("manifest.json", "index.js"):
            info = zipfile.ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            with open(os.path.join(plugin_dir, name), "rb") as handle:
                archive.writestr(info, handle.read())
    with open(out_path, "rb") as handle:
        return handle.read()


def main() -> int:
    plugins_dir = os.path.join(ROOT, "plugins")
    dist_dir = os.path.join(ROOT, "dist")
    os.makedirs(dist_dir, exist_ok=True)

    previous = {}
    index_path = os.path.join(ROOT, "index.json")
    if os.path.isfile(index_path):
        with open(index_path, encoding="utf-8") as handle:
            previous = {row["id"]: row for row in json.load(handle).get("plugins", [])}

    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    entries = []
    seen = set()
    for name in sorted(os.listdir(plugins_dir)):
        plugin_dir = os.path.join(plugins_dir, name)
        manifest_path = os.path.join(plugin_dir, "manifest.json")
        if not os.path.isdir(plugin_dir) or not os.path.isfile(manifest_path):
            continue
        with open(manifest_path, encoding="utf-8") as handle:
            manifest = json.load(handle)
        plugin_id = manifest["id"]
        if plugin_id in seen:
            raise SystemExit(f"duplicate plugin id: {plugin_id}")
        seen.add(plugin_id)

        zip_name = f"{plugin_id}.zip"
        zip_bytes = build_zip(plugin_dir, os.path.join(dist_dir, zip_name))
        sha256 = hashlib.sha256(zip_bytes).hexdigest()
        old = previous.get(plugin_id, {})
        updated_at = old.get("updatedAt") if old.get("download", {}).get("sha256") == sha256 else now
        entries.append({
            "id": plugin_id,
            "name": manifest["name"],
            "mediaType": manifest["mediaType"],
            "version": manifest["version"],
            "apiVersion": manifest["apiVersion"],
            "author": manifest["author"],
            "description": manifest.get("description", ""),
            "license": manifest.get("license", "UNLICENSED"),
            "languages": manifest.get("languages", ["zh-CN"]),
            "permissions": {"network": {"origins": manifest["permissions"]["network"]["origins"]}},
            "download": {
                "url": BASE_URL + "dist/" + zip_name,
                "sha256": sha256,
                "size": len(zip_bytes),
            },
            "updatedAt": updated_at or now,
        })
        print(f"{plugin_id} {manifest['version']} {len(zip_bytes)} bytes sha256={sha256}")

    index = {
        "schemaVersion": 1,
        "name": INDEX_NAME,
        "description": INDEX_DESCRIPTION,
        "plugins": entries,
        "updatedAt": now,
    }
    # Keep the top-level timestamp stable when nothing else changed.
    if os.path.isfile(index_path):
        with open(index_path, encoding="utf-8") as handle:
            old_index = json.load(handle)
        comparable = dict(index, updatedAt=old_index.get("updatedAt"))
        if comparable == old_index:
            index["updatedAt"] = old_index["updatedAt"]

    with open(index_path, "w", encoding="utf-8") as handle:
        json.dump(index, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    print(f"index.json: {len(entries)} plugin(s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
