# The Publisher: imports a job's bundle, checks it, and creates its commits. Debian trixie for git
# 2.47, and Node 24 to run `mergeloop-publisher`.
#
# Every input is pinned: each image by digest, each Debian package by version from a dated snapshot,
# so a build with a changed upstream fails rather than changes. What it downloads is those images and
# the one apt step; every other step runs with no network.

FROM node:24.23.0-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143 AS node

FROM debian:trixie-20261123-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
COPY publisher/debian.sources /etc/apt/sources.list.d/debian.sources
# A snapshot's Release file carries the date it was taken, so its validity window has passed: only
# that date check is off; signatures are checked. The install's logs and caches, which record when
# it ran, are not kept.
RUN apt-get -o Acquire::Check-Valid-Until=false update \
    && apt-get install -y --no-install-recommends \
        git=1:2.47.3-0+deb13u1 \
        ca-certificates=20250419+deb13u1 \
    && rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log /var/cache/ldconfig/aux-cache
COPY --from=node /usr/local/bin/node /usr/local/bin/node
# The program's user, and its work directory: a fresh bare repository per run goes under /work.
RUN --network=none useradd --create-home --uid 1000 --user-group --shell /usr/sbin/nologin git \
    && install -d -o git -g git -m 0700 /work
COPY --chmod=0755 publisher/entrypoint.sh /usr/local/bin/entrypoint
# A stub until the real program is bundled in: it proves the contract the program runs under.
COPY --chmod=0755 stub/stub.mjs /usr/local/bin/mergeloop-publisher
ENTRYPOINT ["/usr/local/bin/entrypoint"]
# The base image's command is not the entrypoint's: it takes none.
CMD []
