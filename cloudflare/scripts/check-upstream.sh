#!/bin/sh
# Most of upstream's changes arrive by merging. These files don't: they were
# rewritten for Workers. This shows what changed in them since the rewrite was
# last compared with them, which was at the commit in ../upstream-reviewed.
#
#   npm run check:upstream              what changed
#   npm run check:upstream -- --diff    how
#   npm run check:upstream -- --done    it's taken care of
set -eu
cd "$(dirname "$0")/../.."

reviewed=$(cat cloudflare/upstream-reviewed)
set -- "${1:-}" \
    compose.yml \
    svc/nginx/nginx.conf.j2 \
    svc/extension-proxy/src \
    ':(exclude)svc/extension-proxy/src/google_cup.rs' \
    svc/minipush/lib/server.ts \
    svc/minipush/lib/home \
    svc/minipush/lib/mesh/dispatch.ts \
    svc/minipush/lib/mesh/router.ts \
    svc/minipush/lib/ua/handlers.ts \
    svc/minipush/lib/ua/server.ts \
    svc/minipush/lib/ua/state.ts \
    svc/minipush/lib/util/ratelimit.ts \
    svc/minipush/lib/webpush/server.ts
mode=$1
shift

if [ "$mode" = --done ]; then
    git rev-parse HEAD > cloudflare/upstream-reviewed
    echo "Noted in cloudflare/upstream-reviewed, commit it."
    exit
fi

if git diff --quiet "$reviewed" HEAD -- "$@"; then
    echo "Nothing changed upstream that has to be ported."
    exit
fi

if [ "$mode" = --diff ]; then
    git diff "$reviewed" HEAD -- "$@"
    exit
fi

git --no-pager diff --stat "$reviewed" HEAD -- "$@"
message="Upstream changed files that were rewritten for Workers. It still\
 works as before, but see if the changes are needed in cloudflare/ too."
if [ -n "${GITHUB_ACTIONS:-}" ]; then
    echo "::warning::$message"
else
    echo
    echo "$message"
fi
