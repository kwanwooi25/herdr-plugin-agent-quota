#!/bin/sh
# Run node for a Herdr plugin command: `sh scripts/node.sh <script> [args]`.
#
# A Herdr server started over SSH (as `herdr machine` does on the remote
# side) inherits a bare PATH such as /usr/bin:/bin:/usr/sbin:/sbin, which
# misses Homebrew, nvm, volta and the like. When node is not on PATH, take
# PATH from the user's login shell, plus the usual Homebrew prefixes, and
# export it so the CLIs the plugin runs later (herdr, agy, grok) are found
# too.
if ! command -v node >/dev/null 2>&1; then
  # The last line only: a login profile may print its own output first.
  login_path=$("${SHELL:-/bin/sh}" -lc 'printf "\n%s\n" "$PATH"' </dev/null 2>/dev/null | tail -n 1)
  PATH="${login_path:+$login_path:}$PATH:/opt/homebrew/bin:/usr/local/bin"
  export PATH
fi
exec node "$@"
