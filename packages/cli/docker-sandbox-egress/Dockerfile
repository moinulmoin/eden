FROM node:24-bookworm@sha256:cc20f01f0ea153efb1ec65804424f45637920784bba93874171d228c386fcb5f
RUN install -d -m 0755 -o 1000 -g 1000 /run/eden-proxy
COPY policy.mjs proxy.mjs sockets.mjs /opt/eden-egress/
USER 1000:1000
ENTRYPOINT ["node", "/opt/eden-egress/proxy.mjs"]
