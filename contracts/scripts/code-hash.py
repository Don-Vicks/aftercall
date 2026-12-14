#!/usr/bin/env python3
"""Prints a wasm file's NEAR code hash: base58 of its SHA-256, as `view_account` shows `code_hash`."""
import hashlib
import sys

ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

digest = hashlib.sha256(open(sys.argv[1], "rb").read()).digest()
n, out = int.from_bytes(digest, "big"), ""
while n:
    n, r = divmod(n, 58)
    out = ALPHABET[r] + out
print(out)
