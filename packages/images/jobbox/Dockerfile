# The JobBox: runs one job, the job program `mergeloop-job` with the agent CLIs, against a PR's
# code. Node 24 on Debian bookworm, with the toolchains a PR's verify commands and generators use:
# git, a C toolchain, pkg-config, Python 3, Go, Rust, uv and bun.
#
# Every input is pinned: each image by digest; each Debian package through the snapshot's signed
# index files, pinned by their own SHA-256; and the agent CLIs by version, with each package's
# checksum in `cli/package-lock.json`. A build with a changed upstream fails rather than changes.
# What it downloads is those images, the one apt step and the one `npm ci`; every other step runs
# with no network.

FROM golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS go
FROM rust:1.100.1-slim-bookworm@sha256:e7e97f5b70b6b2ddad4aa07a235d2cf56863618ea254483aebf9e93fbac6f3bc AS rust
# The Rust image leaves its toolchains writable by anyone: here only root writes them, and
# `cargo install` writes under the program's own CARGO_HOME. Set before the copy, so no layer holds
# the toolchains twice.
RUN --network=none find /usr/local/cargo /usr/local/rustup -perm /022 -exec chmod go-w {} +
FROM ghcr.io/astral-sh/uv:0.13.12@sha256:9a080616fc96583cc7014041433121eec66b0e00d255a25b4d9ba81397716fbb AS uv
FROM oven/bun:1.4.5-debian@sha256:3dddea58e1f8f2240eca906b023fedb944f9a8352515a35309fd0c879fe00aaa AS bun

# The agent CLIs: `npm ci` takes exactly the lockfile's packages, checks each one's checksum, asks
# the registry nothing else, and runs none of their scripts.
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS cli
WORKDIR /opt/mergeloop-cli
COPY jobbox/cli/package.json jobbox/cli/package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund --no-update-notifier
# Claude Code's own install script, with no network: it puts the platform's native binary in
# place of its placeholder. The pinned version it then prints is the proof it did.
RUN --network=none node node_modules/@anthropic-ai/claude-code/install.cjs \
    && test "$(node_modules/@anthropic-ai/claude-code/bin/claude.exe --version)" = "2.1.332 (Claude Code)"

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
# The archive as it stood at one instant, in place of the base image's own sources.
COPY jobbox/debian.sources /etc/apt/sources.list.d/debian.sources
COPY jobbox/InRelease.sha256 /etc/apt/InRelease.sha256
# A snapshot's index carries the date it was signed, so its validity window has passed: that one
# date check is off. In its place, each signed index must be the very one pinned here, so no older
# signed index can stand in; apt then checks every package, those pulled in too, against it. The
# install's logs and caches, which record when it ran, are not kept.
RUN apt-get -o Acquire::Check-Valid-Until=false update \
    && sha256sum --strict --check /etc/apt/InRelease.sha256 \
    && apt-get install -y --no-install-recommends git=1:2.39.5-0+deb12u3 ca-certificates=20250419~deb12u2 build-essential=12.9 pkg-config=1.8.1-1 python3=3.11.2-1+b1 python3-pip=23.0.1+dfsg-1 python3-venv=3.11.2-1+b1 \
    && rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log /var/log/alternatives.log /var/cache/ldconfig/aux-cache
# Shims for pnpm and yarn, which fetch the version a repository names when first run; Node's
# compile cache from running it is not kept. The system's shared directories other than /tmp are
# not the program's to write.
RUN --network=none corepack enable \
    && rm -rf /tmp/node-compile-cache \
    && chmod 0755 /var/tmp /run/lock
COPY --from=go /usr/local/go /usr/local/go
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=rust /usr/local/cargo /usr/local/cargo
COPY --from=uv /uv /uvx /usr/local/bin/
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
# One layer per CLI, each about 400 MB, rather than one of twice that.
COPY --from=cli /opt/mergeloop-cli/node_modules/@anthropic-ai /opt/mergeloop-cli/node_modules/@anthropic-ai
COPY --from=cli /opt/mergeloop-cli/node_modules/@openai /opt/mergeloop-cli/node_modules/@openai
RUN --network=none ln -s /opt/mergeloop-cli/node_modules/@anthropic-ai/claude-code/bin/claude.exe /usr/local/bin/claude \
    && ln -s /opt/mergeloop-cli/node_modules/@openai/codex/bin/codex.js /usr/local/bin/codex
COPY --chmod=0755 jobbox/entrypoint.sh /usr/local/bin/entrypoint
# The job program, one file of Node built from the repository by `bundle.ts` before the build. Named
# with no extension, Node reads it as a module by its syntax: no `package.json` above it says
# otherwise, and every directory above it is root's alone, so none can be put there.
COPY --chmod=0755 jobbox/program/mergeloop-job.mjs /usr/local/bin/mergeloop-job
ENTRYPOINT ["/usr/local/bin/entrypoint"]
# The base image's command is not the entrypoint's: it takes none.
CMD []
