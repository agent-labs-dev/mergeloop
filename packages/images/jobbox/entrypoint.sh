#!/bin/sh
# PID 1, as root. Installs the platform's CA, which exists only once the container runs, then drops
# to `node` for good and runs the job program under a hard time limit; one exec chain, so the
# exports survive the drop. It runs nothing unless the CA is a certificate, installed readable by
# `node`, and taken into the system's store: the program's requests out, through the platform's
# HTTPS intercept, need it. What is installed is the one certificate parsed, the file's first, read
# once. Each tool that keeps a CA store of its own is pointed at the system's.
set -eu
openssl x509 -in /etc/cloudflare/certs/cloudflare-containers-ca.crt -out /usr/local/share/ca-certificates/cloudflare-containers-ca.crt
chmod 0644 /usr/local/share/ca-certificates/cloudflare-containers-ca.crt
update-ca-certificates >/dev/null
openssl verify -partial_chain -CAfile /etc/ssl/certs/ca-certificates.crt /usr/local/share/ca-certificates/cloudflare-containers-ca.crt >/dev/null
# The drop: to node and node's groups only; no capability permitted, effective, inheritable or
# ambient; no new privileges, ever; no variable of the caller's, TERM included. The bounding set
# is the runtime's. PATH ends with the one directory the program may write, so nothing it puts
# there runs in place of a tool.
unset TERM
exec setpriv --reuid node --regid node --init-groups --inh-caps=-all --no-new-privs --reset-env -- sh -c '
  export HOME=/home/node \
         PATH=/usr/local/cargo/bin:/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin:/home/node/go/bin \
         RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/home/node/.cargo \
         NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt \
         SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
         REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
         PIP_CERT=/etc/ssl/certs/ca-certificates.crt \
         CARGO_HTTP_CAINFO=/etc/ssl/certs/ca-certificates.crt \
         GIT_SSL_CAINFO=/etc/ssl/certs/ca-certificates.crt \
         UV_NATIVE_TLS=1
  exec timeout -k 10s 47m mergeloop-job --remote http://job.mergeloop.internal/jobs/self'
