#!/bin/sh
# Writes a fresh random control token to the env file given ($1). Never commit that file.
umask 077
printf 'SPIKE_TOKEN=%s\n' "$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" > "$1"
