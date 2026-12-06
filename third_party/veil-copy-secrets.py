#!/usr/bin/env python3
"""Re-seal the Cloudflare secrets into veil-vpn.

GitHub hands a workflow the plaintext secret, so this runs in the repo that already holds
CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, encrypts both with the *target* repo's public
key, and uploads them there. Nothing is printed but a status line.
"""
import base64
import json
import os
import sys
import urllib.error
import urllib.request

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import padding

TARGET = "InfinitumCorp/veil-vpn"
GH = "https://api.github.com/repos/" + TARGET
HDR = {
    "authorization": "Bearer " + os.environ["GH_TOKEN"],
    "accept": "application/vnd.github+json",
}


def api(path, data=None, extra=None):
    headers = dict(HDR, **(extra or {}))
    request = urllib.request.Request(GH + path, data=data, headers=headers, method="PUT" if data else "GET")
    with urllib.request.urlopen(request) as response:
        return json.load(response)


def seal(pub, value):
    return base64.b64encode(pub.encrypt(value.encode(), padding.PKCS1v15())).decode()


def main():
    key = api("/actions/secrets/public-key")
    pub = serialization.load_der_public_key(base64.b64decode(key["key"]))
    for name in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"):
        value = os.environ.get("SRC_" + name.split("_", 1)[1])
        if not value:
            print(name, "missing in source repo")
            continue
        body = json.dumps({"encrypted_value": seal(pub, value), "key_id": key["key_id"]}).encode()
        try:
            api(f"/actions/secrets/{name}", body, {"content-type": "application/json"})
            print(name, "copied (", len(value), "chars )")
        except urllib.error.HTTPError as err:
            print(name, "failed", err.code, err.read().decode()[:200])
            raise


if __name__ == "__main__":
    main()
