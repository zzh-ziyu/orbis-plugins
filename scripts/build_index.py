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
import binascii
import struct

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
# Download URLs go through a mainland-China reachable GitHub proxy mirror so
# subscription and installs work without VPN (raw.githubusercontent.com and
# jsDelivr are unreliable there, and VPN fake-ip trips Orbis's LAN check).
# Orbis verifies each zip against the sha256 in index.json.
BASE_URL = "https://gh-proxy.org/https://raw.githubusercontent.com/zzh-ziyu/orbis-plugins/main/"
# Fallback download mirrors (index schema: download.mirrors) so a gh-proxy
# outage does not make every plugin uninstallable.
MIRROR_BASES = [
    "https://raw.githubusercontent.com/zzh-ziyu/orbis-plugins/main/",
    "https://cdn.jsdelivr.net/gh/zzh-ziyu/orbis-plugins@main/",
    "https://zzh-ziyu.github.io/orbis-plugins/",
]
INDEX_NAME = "Zhang 的 Orbis 插件"
INDEX_DESCRIPTION = "个人 Orbis 连接器订阅目录。插件只提供连接逻辑，不含书籍与令牌；私有书库仍保持私有。"


def build_zip(plugin_dir: str, out_path: str) -> bytes:
    """Write the store-only deterministic ZIP dialect Orbis's toolchain emits
    (stored entries, 1980-01-01 timestamps, UTF-8 flag, no extra fields),
    byte-identical to orbis-connector-starter's market/zip.mjs zipStore().
    A plain deflated zipfile archive fails their readStoredZip validation."""
    locals_ = []
    centrals = []
    offset = 0
    dos_time, dos_date = 0, (0 << 9) | (1 << 5) | 1
    for name in ("manifest.json", "index.js"):
        with open(os.path.join(plugin_dir, name), "rb") as handle:
            data = handle.read()
        name_bytes = name.encode("utf-8")
        crc = binascii.crc32(data) & 0xFFFFFFFF
        local = struct.pack(
            "<IHHHHHIIIHH", 0x04034B50, 20, 0x0800, 0, dos_time, dos_date,
            crc, len(data), len(data), len(name_bytes), 0)
        central = struct.pack(
            "<IHHHHHHIIIHHHHHII", 0x02014B50, 20, 20, 0x0800, 0, dos_time,
            dos_date, crc, len(data), len(data), len(name_bytes),
            0, 0, 0, 0, 0, offset)
        locals_ += [local, name_bytes, data]
        centrals += [central, name_bytes]
        offset += 30 + len(name_bytes) + len(data)
    central_size = sum(len(part) for part in centrals)
    end = struct.pack(
        "<IHHHHIIH", 0x06054B50, 0, 0, 2, 2, central_size, offset, 0)
    blob = b"".join(locals_ + centrals + [end])
    with open(out_path, "wb") as handle:
        handle.write(blob)
    return blob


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
        extra = sorted(set(os.listdir(plugin_dir)) - {"manifest.json", "index.js"})
        if extra:
            print(f"WARNING {name}: files not packaged (only manifest.json+index.js ship): {extra}")
        with open(manifest_path, encoding="utf-8") as handle:
            manifest = json.load(handle)
        for field in ("id", "name", "mediaType", "version", "apiVersion", "author"):
            if not manifest.get(field):
                raise SystemExit(f"{name}/manifest.json: missing required field {field!r}")
        try:
            origins = manifest["permissions"]["network"]["origins"]
        except (KeyError, TypeError):
            raise SystemExit(f"{name}/manifest.json: missing permissions.network.origins")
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
            "permissions": {"network": {"origins": origins}},
            "download": {
                "url": BASE_URL + "dist/" + zip_name,
                "mirrors": [base + "dist/" + zip_name for base in MIRROR_BASES],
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
    # Remove stale dist zips for plugins that no longer exist.
    keep = {f"{entry['id']}.zip" for entry in entries}
    for stale in sorted(set(os.listdir(dist_dir)) - keep):
        if stale.endswith(".zip"):
            os.remove(os.path.join(dist_dir, stale))
            print(f"removed stale dist/{stale}")
    print(f"index.json: {len(entries)} plugin(s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
