# Spike image A: small Debian with curl, setpriv (util-linux), CA tools, and a filler layer so a
# cold pull and the disk accounting (L2, L14) are measurable. Not the job image.
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates util-linux procps \
    && rm -rf /var/lib/apt/lists/* && useradd -m -u 1000 app
# 200 MiB filler (zeros): a measurable uncompressed layer for the disk check. A 512 MiB random
# layer failed Cloudflare's image preparation ("runtime image build failed"); see RESULTS.md.
RUN head -c 209715200 /dev/zero > /opt/filler.bin
COPY entry.sh /opt/entry.sh
RUN chmod 755 /opt/entry.sh
ENTRYPOINT ["/opt/entry.sh"]
