#!/bin/sh
# Builds a universal glass.node, needs the Xcode command line tools and node's headers
set -e
cd "$(dirname "$0")"
INC="$(dirname "$(command -v node)")/../include/node"
clang++ -std=c++17 -fobjc-arc -ObjC++ -bundle -undefined dynamic_lookup \
  -arch arm64 -arch x86_64 -mmacosx-version-min=11.0 \
  -I"$INC" glass.mm -framework AppKit -framework QuartzCore -o glass.node
