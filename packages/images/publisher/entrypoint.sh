#!/bin/sh
# PID 1, as root. Installs the platform's CA, which exists only once the container runs, then drops
# to `git` for good and runs the Publisher under a hard time limit; one exec chain, so the exports
# survive the drop. It runs nothing unless the CA is a certificate, installed readable by `git`,
# and taken into the system's store: the program's requests out, through the platform's HTTPS
# intercept, need it. What is installed is the one certificate parsed, the file's first, read once.
set -eu
openssl x509 -in /etc/cloudflare/certs/cloudflare-containers-ca.crt -out /usr/local/share/ca-certificates/cloudflare-containers-ca.crt
chmod 0644 /usr/local/share/ca-certificates/cloudflare-containers-ca.crt
update-ca-certificates >/dev/null
openssl verify -partial_chain -CAfile /etc/ssl/certs/ca-certificates.crt /usr/local/share/ca-certificates/cloudflare-containers-ca.crt >/dev/null
# The drop: to git and git's groups only; no capability permitted, effective, inheritable or
# ambient; no new privileges, ever; no variable of the caller's, TERM included. The bounding set
# is the runtime's.
unset TERM
exec setpriv --reuid git --regid git --init-groups --inh-caps=-all --no-new-privs --reset-env -- sh -c '
  export HOME=/home/git \
         NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt \
         SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
         GIT_SSL_CAINFO=/etc/ssl/certs/ca-certificates.crt
  exec timeout -k 10s 25m mergeloop-publisher --remote http://job.mergeloop.internal/jobs/self'
