#!/bin/sh
# Installs the anthropic SDK that the Homebrew Hermes build lacks, into $FACTORY_HOME/pylibs.
set -eu
FACTORY_HOME="${FACTORY_HOME:-$HOME/.egf}"
HERMES_PYTHON="$(ls /opt/homebrew/Cellar/hermes-agent/*/libexec/bin/python3 | sort -V | tail -1)"
uv pip install --python "$HERMES_PYTHON" --target "$FACTORY_HOME/pylibs" "anthropic==0.87.0"
