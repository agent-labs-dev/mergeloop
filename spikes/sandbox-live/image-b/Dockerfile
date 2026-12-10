# Spike image B: tiny, to show a second DO class with its own container.
FROM alpine:3.20
RUN apk add --no-cache curl
ENTRYPOINT ["sh", "-c", "echo boot-b > /tmp/boot.log; exec sleep 3600"]
