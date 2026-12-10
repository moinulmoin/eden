# syntax=docker/dockerfile:1.7
# AWS Emulator 1.0.1046 (package 1.0.1046-1), built as the user guide describes:
# https://docs.aws.amazon.com/emulator/latest/userguide/getting-started-docker.html
# Pins: the base image digest, a versioned package URL per architecture, and the package sha256.
FROM public.ecr.aws/amazonlinux/amazonlinux:2023-minimal@sha256:def78a1e7b7c3dc3e6a840ec5b70c94dddcb97099117ae1ba34dc7a39b8ba61d AS package
ARG TARGETARCH
ADD https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/aws-emulator-1.0.1046-1-aarch64.rpm /tmp/aarch64.rpm
ADD https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/aws-emulator-1.0.1046-1-x86_64.rpm /tmp/x86_64.rpm
RUN set -eu; case "$TARGETARCH" in \
      arm64) echo "fc62bf698142278d002e4e2ee75c095055551eb16201e3d7b5b9e9f5fa0567db  /tmp/aarch64.rpm" | sha256sum -c - ; cp /tmp/aarch64.rpm /aws-emulator.rpm ;; \
      amd64) echo "e94a500476a3158cce3b5879fc1db746fa0f603b7f025c7293d2a9c742af20e9  /tmp/x86_64.rpm" | sha256sum -c - ; cp /tmp/x86_64.rpm /aws-emulator.rpm ;; \
      *) echo "unsupported TARGETARCH $TARGETARCH" >&2; exit 1 ;; \
    esac

FROM public.ecr.aws/amazonlinux/amazonlinux:2023-minimal@sha256:def78a1e7b7c3dc3e6a840ec5b70c94dddcb97099117ae1ba34dc7a39b8ba61d
COPY --from=package /aws-emulator.rpm /tmp/aws-emulator.rpm
RUN rpm -i /tmp/aws-emulator.rpm && rm /tmp/aws-emulator.rpm \
    && mkdir -p /home/emulator && chown 1000 /home/emulator
USER 1000
ENV HOME=/home/emulator EMULATOR_BIND_ADDRESS=0.0.0.0
ENTRYPOINT ["aws-emulator"]
