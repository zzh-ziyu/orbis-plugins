#!/usr/bin/env python3
"""One-time Microsoft device-code login to obtain a OneDrive refresh token.

Prerequisite: your own Microsoft Entra app registration
  - Supported account types: any org directory + personal Microsoft accounts
  - Authentication: Allow public client flows = Yes
  - API permissions (delegated, Microsoft Graph): Files.Read, User.Read

Usage:
  python3 scripts/onedrive_device_login.py --client-id <your-client-id>

Open the printed URL, enter the code, sign in and consent. The script then
prints the refresh token ONCE: paste it into the Orbis plugin settings only.
Never commit it, never send it in chat.
"""
import argparse
import json
import sys
import time
import urllib.parse
import urllib.request

BASE = "https://login.microsoftonline.com/common/oauth2/v2.0"
SCOPE = "Files.Read offline_access User.Read"


def post(path: str, fields: dict) -> tuple[int, dict]:
    request = urllib.request.Request(
        BASE + path,
        data=urllib.parse.urlencode(fields).encode(),
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--client-id", required=True)
    args = parser.parse_args()

    status, device = post("/devicecode", {"client_id": args.client_id, "scope": SCOPE})
    if status != 200 or "device_code" not in device:
        print("device code request failed:", json.dumps(device, ensure_ascii=False), file=sys.stderr)
        return 1
    print(device.get("message") or
          f"Open {device['verification_uri']} and enter code: {device['user_code']}")
    interval = int(device.get("interval", 5))
    deadline = time.time() + int(device.get("expires_in", 900))

    while time.time() < deadline:
        time.sleep(interval)
        status, token = post("/token", {
            "client_id": args.client_id,
            "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
            "device_code": device["device_code"],
        })
        if status == 200 and token.get("refresh_token"):
            print("\nLogin succeeded. Paste this refresh token into the Orbis "
                  "OneDrive plugin settings (nowhere else):\n")
            print(token["refresh_token"])
            return 0
        error = token.get("error")
        if error == "authorization_pending":
            continue
        if error == "slow_down":
            interval += 5
            continue
        print("login failed:", json.dumps(token, ensure_ascii=False), file=sys.stderr)
        return 1
    print("device code expired; run the script again", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
