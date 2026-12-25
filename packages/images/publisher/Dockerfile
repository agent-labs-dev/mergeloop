# The Publisher: imports a job's bundle, checks it, and creates its commits. Debian trixie for git
# 2.47, and Node 24 to run `mergeloop-publisher`.
#
# Every input is pinned: each image by digest, and each Debian package through the snapshot's signed
# index files, pinned by their own SHA-256, so a build with a changed upstream fails rather than
# changes. What it downloads is those images and the one apt step; every other step runs with no
# network.

FROM node:24.23.0-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143 AS node

FROM debian:trixie-20261123-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
# The archive as it stood at one instant, in place of the base image's own sources.
COPY publisher/debian.sources /etc/apt/sources.list.d/debian.sources
COPY publisher/InRelease.sha256 /etc/apt/InRelease.sha256
# A snapshot's index carries the date it was signed, so its validity window has passed: that one
# date check is off. In its place, each signed index must be the very one pinned here, so no older
# signed index can stand in; apt then checks every package, those pulled in too, against it. The
# install's logs and caches, which record when it ran, are not kept.
RUN apt-get -o Acquire::Check-Valid-Until=false update \
    && sha256sum --strict --check /etc/apt/InRelease.sha256 \
    && apt-get install -y --no-install-recommends git=1:2.47.3-0+deb13u1 ca-certificates=20250419+deb13u1 \
    && rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log /var/cache/ldconfig/aux-cache
COPY --from=node /usr/local/bin/node /usr/local/bin/node
# The program's user, and its work directory: a fresh bare repository per run goes under /work.
# The system's other shared directories are not the program's to write.
RUN --network=none useradd --create-home --uid 1000 --user-group --shell /usr/sbin/nologin git \
    && install -d -o git -g git -m 0700 /work \
    && chmod 0755 /var/tmp /run/lock
COPY --chmod=0755 publisher/entrypoint.sh /usr/local/bin/entrypoint
# The Publisher's program, one file of Node built from the repository by `bundle.ts` before the
# build: it runs the git above, under `/work`, as `git`.
COPY --chmod=0755 publisher/program/mergeloop-publisher.mjs /usr/local/bin/mergeloop-publisher
ENTRYPOINT ["/usr/local/bin/entrypoint"]
# The base image's command is not the entrypoint's: it takes none.
CMD []
