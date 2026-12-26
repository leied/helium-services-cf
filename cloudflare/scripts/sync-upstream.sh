#!/bin/sh
# Merges the latest helium-services into this fork, and checks that the
# Workers still work with it. Doesn't push anything.
set -eu
cd "$(dirname "$0")/.."

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "There are changes which aren't committed, commit those first." >&2
    exit 1
fi

git remote get-url upstream > /dev/null 2>&1 \
    || git remote add upstream https://github.com/imputnet/helium-services.git
git fetch --no-tags upstream main
git merge --no-edit upstream/main

pnpm install --frozen-lockfile
pnpm run check
pnpm test
pnpm --silent run check:upstream

echo
echo "All good. Once this is pushed, GitHub deploys it."
