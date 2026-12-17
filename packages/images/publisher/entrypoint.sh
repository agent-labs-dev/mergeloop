#!/bin/sh
# PID 1, as root: installs the platform's CA, which exists only once the container runs, then drops
# to `git` for good and runs the Publisher under a hard time limit. One exec chain, so the exports
# survive the drop. With no CA it runs nothing: its requests out, through the platform's HTTPS
# intercept, need it.
set -eu
cp /etc/cloudflare/certs/cloudflare-containers-ca.crt /usr/local/share/ca-certificates/
update-ca-certificates >/dev/null
exec setpriv --reuid git --regid git --init-groups --no-new-privs --reset-env -- sh -c '
  export HOME=/home/git \
         NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt \
         SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
         GIT_SSL_CAINFO=/etc/ssl/certs/ca-certificates.crt
  exec timeout -k 10s 25m mergeloop-publisher --remote http://job.mergeloop.internal/jobs/self'
