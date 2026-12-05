#!/usr/bin/env python3
import argparse
import hashlib

parser = argparse.ArgumentParser(description="Calculate the SHA-256 of a delivered product image.")
parser.add_argument("file", type=argparse.FileType("rb"))
args = parser.parse_args()
with args.file as source:
    digest = hashlib.sha256()
    for chunk in iter(lambda: source.read(65536), b""):
        digest.update(chunk)
    print(digest.hexdigest())
