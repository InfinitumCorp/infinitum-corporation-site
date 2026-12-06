#!/usr/bin/env python3
"""Re-seal the Cloudflare secrets into veil-vpn.

GitHub hands a workflow the plaintext secret, so this runs in the repo that already holds
CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, seals both with the *target* repo's public key,
and uploads them there. Nothing is printed but a status line.

The target key is a 32-byte Curve25519 sealing key, so a value is sealed with libsodium's
crypto_box_seal (X25519 + ChaCha20-Poly1305), not RSA-OAEP.
"""
import base64
import json
import os
import urllib.error
import urllib.request

from nacl.public import PublicKey, SealedBox

TARGET = os.environ.get("TARGET_REPO", "InfinitumCorp/veil-vpn")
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


def main():
    key = api("/actions/secrets/public-key")
    box = SealedBox(PublicKey(base64.b64decode(key["key"])))
    for name in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"):
        value = os.environ.get("SRC_" + name.split("_", 1)[1])
        if not value:
            print(name, "missing in source repo")
            continue
        sealed = base64.b64encode(box.encrypt(value.encode())).decode()
        body = json.dumps({"encrypted_value": sealed, "key_id": key["key_id"]}).encode()
        try:
            api(f"/actions/secrets/{name}", body, {"content-type": "application/json"})
            print(name, "copied (", len(value), "chars )")
        except urllib.error.HTTPError as err:
            print(name, "failed", err.code, err.read().decode()[:200])
            raise


if __name__ == "__main__":
    main()
