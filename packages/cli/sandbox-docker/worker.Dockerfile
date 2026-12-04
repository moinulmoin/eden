FROM node:24-bookworm@sha256:cc20f01f0ea153efb1ec65804424f45637920784bba93874171d228c386fcb5f AS init
COPY worker-init.c /tmp/worker-init.c
RUN cc -std=c11 -O2 -Wall -Wextra -Werror /tmp/worker-init.c -o /worker-init

FROM node:24-bookworm@sha256:cc20f01f0ea153efb1ec65804424f45637920784bba93874171d228c386fcb5f
COPY --from=init /worker-init /opt/eden-sandbox/worker-init
COPY protocol.mjs workspace.mjs worker.mjs worker-exec.mjs relay.mjs sockets.mjs /opt/eden-sandbox/
RUN install -d -o 1000 -g 1000 -m 0700 /workspace /workspace/.home
ENV HOME=/workspace/.home TMPDIR=/tmp LANG=C.UTF-8 TERM=dumb
USER 1000:1000
WORKDIR /workspace
ENTRYPOINT ["/opt/eden-sandbox/worker-init"]
CMD ["none"]
