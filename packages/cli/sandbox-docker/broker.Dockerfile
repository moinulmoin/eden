FROM node:24-bookworm@sha256:cc20f01f0ea153efb1ec65804424f45637920784bba93874171d228c386fcb5f
COPY admin.mjs broker.mjs broker-core.mjs disk.mjs engine.mjs gateway.mjs ledger.mjs offline.mjs protocol.mjs /opt/eden-sandbox/
RUN install -d -m 0700 /var/lib/eden-sandbox
ENTRYPOINT ["/usr/bin/flock","--nonblock","--no-fork","/var/lib/eden-sandbox/.writer.lock","/usr/local/bin/node","/opt/eden-sandbox/broker.mjs"]
