#!/bin/sh
# Runs the AWS Emulator check. See docs/validation.md, "AWS Emulator check".
#
# Needs a built workspace (pnpm run build), Docker, curl and the Node version in .nvmrc. Starts one
# emulator container and removes it, the candidate image and every scratch file on exit. The check's
# shell holds no AWS credentials but the emulator's own run keys.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
root=$(CDPATH= cd -- "$here/../.." && pwd -P)
version=1.0.1046
emulator="eden-aws-emulator:$version"
candidate="eden-aws-emulator-candidate:$$"
name="eden-aws-emulator-$$"
work=$(mktemp -d "${TMPDIR:-/tmp}/eden-aws-emulator.XXXXXX")
keep=0
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker image rm "$candidate" >/dev/null 2>&1 || true
  if [ "$keep" = 1 ]; then
    [ ! -f "$work/state/calls.json" ] || cp "$work/state/calls.json" "$work/calls.json"
    rm -rf "$work/home" "$work/image.tar" "$work/payload.bin" "$work/Dockerfile" "$work/state"
    echo "Per-call log kept at $work/calls.json" >&2
  else
    rm -rf "$work"
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

mkdir -p "$work/home" "$work/state"
docker build -q -t "$emulator" "$here" >/dev/null

# A 12 MiB scratch image gives the publication two upload parts without pulling a base image.
printf 'FROM scratch\nCOPY payload.bin /payload.bin\n' >"$work/Dockerfile"
head -c 12582912 /dev/urandom >"$work/payload.bin"
docker build --platform linux/amd64 -q -t "$candidate" "$work" >/dev/null
image_id=$(docker image inspect --format '{{.Id}}' "$candidate")
engine=$(docker info --format 'Docker Engine {{.ServerVersion}}, storage driver {{.Driver}}{{range .DriverStatus}}, {{index . 0}} {{index . 1}}{{end}}')
docker image save --output "$work/image.tar" "$image_id"

docker run -d --rm --name "$name" --user "$(id -u):$(id -g)" --memory=2g --memory-swap=2g \
  -p 127.0.0.1:9297:9297 -e EMULATOR_TELEMETRY=off -v "$work/home:/home/emulator" \
  "$emulator" -p 9297 -t off --idle-timeout 3600 >/dev/null
i=0
until curl --silent --fail --cacert "$work/home/.aws/emulator/9297/ca.pem" https://127.0.0.1:9297/__admin/health >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -ge 60 ]; then echo "The emulator did not become healthy." >&2; exit 2; fi
  sleep 1
done

emu="$work/home/.aws/emulator/9297"
key() { awk -F '[[:space:]]*=[[:space:]]*' -v k="$1" '$1==k{print $2}' "$emu/emulator_credentials"; }
cd "$root"
status=0
env -i PATH="$PATH" HOME="$work/home" TMPDIR="${TMPDIR:-/tmp}" LANG=en_US.UTF-8 \
  EDEN_AWS_EMULATOR_ENDPOINT=https://127.0.0.1:9297 EDEN_AWS_EMULATOR_WORK="$work/state" EDEN_AWS_EMULATOR_VERSION="$version" EDEN_AWS_EMULATOR_ENGINE="$engine" \
  EDEN_AWS_EMULATOR_IMAGE="$image_id" EDEN_AWS_EMULATOR_ARCHIVE="$work/image.tar" \
  NODE_EXTRA_CA_CERTS="$emu/ca.pem" AWS_ACCESS_KEY_ID="$(key aws_access_key_id)" AWS_SECRET_ACCESS_KEY="$(key aws_secret_access_key)" \
  AWS_EC2_METADATA_DISABLED=true \
  node --import "$here/guard.mjs" --import "$here/endpoint.mjs" "$here/run.mjs" || status=$?
[ "$status" -eq 0 ] || keep=1
echo "AWS Emulator check exit status: $status (0 passed, 1 a request was refused, 2 the harness failed, 70 a request tried to leave loopback)."
exit "$status"
