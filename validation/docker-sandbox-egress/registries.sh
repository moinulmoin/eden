#!/bin/sh
set -eu
cd /tmp
mkdir -p "$HOME"

git --version
node --version
npm --version
python3 --version

GIT_TERMINAL_PROMPT=0 git clone --quiet --depth 1 https://github.com/octocat/Hello-World.git fixture-git
git -C fixture-git rev-parse --verify HEAD
test -s fixture-git/README
if redirect=$(curl -sSL --max-time 20 -o /dev/null -w '%{num_redirects}:%{http_connect}' \
  https://github.com/octocat/Hello-World/archive/refs/heads/master.tar.gz 2>/dev/null); then
  exit 1
fi
test "$redirect" = "1:403"
printf '%s\n' 'GitHub archive redirect refused by registries'

npm install --prefix /tmp/fixture-npm --registry https://registry.npmjs.org --ignore-scripts \
  --no-audit --no-fund --loglevel error --fetch-retries 0 --fetch-timeout 20000 is-number@7.0.0
node -e 'require("node:assert/strict").equal(require("/tmp/fixture-npm/node_modules/is-number/package.json").version,"7.0.0")'

wheel=pip-25.3-py3-none-any.whl
curl -fsS --max-time 25 \
  "https://files.pythonhosted.org/packages/44/3c/d717024885424591d5376220b5e836c2d5293ce2011523c9de23ff7bf068/$wheel" \
  -o "$wheel"
printf '%s  %s\n' 9655943313a94722b7774661c21049070f6bbb0a1516bf02f7c8d5d9201514cd "$wheel" | sha256sum -c -
PYTHONPATH="/tmp/$wheel" python3 -m pip --version
PYTHONPATH="/tmp/$wheel" python3 -m pip --isolated --disable-pip-version-check download \
  --no-deps --only-binary :all: --no-cache-dir --index-url https://pypi.org/simple \
  --timeout 15 --retries 0 --dest /tmp/fixture-pip idna==3.11
test -s fixture-pip/idna-3.11-py3-none-any.whl
