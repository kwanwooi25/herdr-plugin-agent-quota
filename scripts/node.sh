#!/bin/sh
# Run node for a Herdr plugin command: `sh scripts/node.sh <script> [args]`.
#
# A Herdr server started over SSH (as `herdr machine` does on the remote
# side) inherits a bare PATH such as /usr/bin:/bin:/usr/sbin:/sbin, which
# misses Homebrew, nvm, volta and the like. When node is not on PATH, take
# PATH from the user's login shell, plus the usual Homebrew prefixes, and
# export it so the CLIs the plugin runs later (herdr, agy, grok) are found
# too. A login shell reads the login profile (~/.zprofile, ~/.bash_profile,
# fish's config), not ~/.zshrc.
if ! command -v node >/dev/null 2>&1; then
  # Read the exported PATH from env rather than echoing $PATH, which fish
  # holds as a list; a profile's own output can't pass for a PATH= line.
  login_path=$("${SHELL:-/bin/sh}" -lc env </dev/null 2>/dev/null | sed -n 's/^PATH=//p' | tail -n 1)
  login_path=${login_path%:}
  PATH="${login_path:+$login_path:}$PATH:/opt/homebrew/bin:/usr/local/bin"
  export PATH
fi
exec node "$@"
