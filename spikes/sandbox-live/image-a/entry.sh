#!/bin/sh
# As root: record what the platform gave us, install the intercept CA if present, then drop to
# uid 1000 with a reset environment and the CA variables exported in the same exec chain.
CA=/etc/cloudflare/certs/cloudflare-containers-ca.crt
{
  echo "boot $(date -u +%FT%TZ) uid=$(id -u)"
  if [ -f "$CA" ]; then echo "ca-present"; cp "$CA" /usr/local/share/ca-certificates/cf-intercept.crt && update-ca-certificates >/dev/null 2>&1 && echo "ca-installed"; else echo "ca-absent"; fi
  df -k / | tail -1 | awk '{print "df_root_kb total=" $2 " used=" $3 " avail=" $4}'
} > /tmp/boot.log 2>&1
chmod 644 /tmp/boot.log
exec setpriv --reuid 1000 --regid 1000 --init-groups --reset-env -- sh -c '
  export HOME=/home/app PATH=/usr/local/bin:/usr/bin:/bin SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt CURL_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
  echo "dropped uid=$(id -u) home=$HOME" > /tmp/dropped.log
  exec timeout -k 10s 60m sleep infinity'
