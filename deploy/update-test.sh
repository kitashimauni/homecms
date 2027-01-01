#!/usr/bin/env bash
set -euo pipefail

script="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/update.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

git init -q --bare --initial-branch=main "$tmp/remote"
git init -q --initial-branch=main "$tmp/source"
git -C "$tmp/source" config user.name Test
git -C "$tmp/source" config user.email test@example.invalid
mkdir -p "$tmp/source/deploy" "$tmp/bin"
cp "$script" "$tmp/source/deploy/update.sh"
printf 'initial\n' > "$tmp/source/app.txt"
printf 'services: {}\n' > "$tmp/source/compose.yml"
printf '.env\n' > "$tmp/source/.gitignore"
git -C "$tmp/source" add .
git -C "$tmp/source" commit -qm initial
git -C "$tmp/source" remote add origin "$tmp/remote"
git -C "$tmp/source" push -qu origin main
git clone -q "$tmp/remote" "$tmp/server"
git -C "$tmp/server" config user.name Test
git -C "$tmp/server" config user.email test@example.invalid
printf 'secret=keep\n' > "$tmp/server/.env"
printf 'local sites mount\n' >> "$tmp/server/compose.yml"
mkdir -p "$tmp/server/repos/site"
printf 'keep\n' > "$tmp/server/repos/site/post.md"

export DEPLOY_TEST_ROOT="$tmp/server"
export DEPLOY_TEST_LOG="$tmp/docker.log"
export PATH="$tmp/bin:$PATH"
cat > "$tmp/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
set -euo pipefail
[[ "$PWD" == "$DEPLOY_TEST_ROOT" ]]
printf '%s\n' "$*" >> "$DEPLOY_TEST_LOG"
if [[ "$*" == "compose up --help" ]]; then
  echo ' --wait-timeout'
fi
if [[ -n "${DEPLOY_TEST_FAIL:-}" && "$*" == *"$DEPLOY_TEST_FAIL"* ]]; then
  exit 1
fi
DOCKER
chmod +x "$tmp/bin/docker"

run_update() {
  : > "$DEPLOY_TEST_LOG"
  # Running outside the checkout should still use the checkout's Compose project.
  (cd "$tmp" && bash "$tmp/server/deploy/update.sh" "$@")
}

expect_failure() {
  if run_update "$@"; then
    echo 'expected update to fail' >&2
    exit 1
  fi
}

assert_not_called() {
  if grep -Fq -- "$1" "$DEPLOY_TEST_LOG"; then
    echo "unexpected Docker invocation: $1" >&2
    exit 1
  fi
}

printf 'latest\n' > "$tmp/source/app.txt"
# Exercise a self-update too: the running script must not read a changed tail.
printf '\n# upstream revision\n' >> "$tmp/source/deploy/update.sh"
git -C "$tmp/source" commit -qam update
git -C "$tmp/source" push -q

run_update
test "$(git -C "$tmp/server" rev-parse HEAD)" = "$(git -C "$tmp/source" rev-parse HEAD)"
test "$(cat "$tmp/server/app.txt")" = latest
test "$(cat "$tmp/server/.env")" = secret=keep
test "$(cat "$tmp/server/repos/site/post.md")" = keep
grep -q 'local sites mount' "$tmp/server/compose.yml"
cat > "$tmp/expected" <<'EXPECTED'
compose version
info
compose up --help
compose --env-file .env config --quiet
compose --env-file .env build --pull hugo-cms
compose --env-file .env up -d --no-build --pull never --wait --wait-timeout 120 hugo-cms
compose --env-file .env exec -T hugo-cms curl --fail --silent --show-error --max-time 10 --output /dev/null http://127.0.0.1:8080/ready
compose --env-file .env ps hugo-cms
EXPECTED
diff -u "$tmp/expected" "$DEPLOY_TEST_LOG"

run_update --with-tools
sed -e '/config --quiet/a compose --env-file .env --profile tools config --quiet' \
    -e '/^compose --env-file .env build --pull/a compose --env-file .env --profile tools run --rm --no-deps --pull never tool-bootstrap' \
    "$tmp/expected" > "$tmp/expected-tools"
diff -u "$tmp/expected-tools" "$DEPLOY_TEST_LOG"

export DEPLOY_TEST_FAIL='build --pull'
expect_failure
assert_not_called 'up -d'
export DEPLOY_TEST_FAIL='run --rm'
expect_failure --with-tools
assert_not_called 'up -d'
export DEPLOY_TEST_FAIL='up -d'
expect_failure
assert_not_called '/ready'
export DEPLOY_TEST_FAIL='/ready'
expect_failure
assert_not_called 'ps hugo-cms'
unset DEPLOY_TEST_FAIL

expect_failure --invalid
test ! -s "$DEPLOY_TEST_LOG"
mv "$tmp/server/.env" "$tmp/saved.env"
expect_failure
test ! -s "$DEPLOY_TEST_LOG"
mv "$tmp/saved.env" "$tmp/server/.env"

printf 'dirty\n' >> "$tmp/server/app.txt"
expect_failure
test ! -s "$DEPLOY_TEST_LOG"
git -C "$tmp/server" restore app.txt

git -C "$tmp/server" switch -qc other
expect_failure
test ! -s "$DEPLOY_TEST_LOG"
git -C "$tmp/server" switch -q main

git -C "$tmp/server" remote set-url origin "$tmp/nonexistent"
expect_failure
assert_not_called 'build --pull'
git -C "$tmp/server" remote set-url origin "$tmp/remote"

printf 'upstream compose change\n' > "$tmp/source/compose.yml"
git -C "$tmp/source" commit -qam compose-change
git -C "$tmp/source" push -q
expect_failure
assert_not_called 'build --pull'
grep -q 'local sites mount' "$tmp/server/compose.yml"

git -C "$tmp/server" restore compose.yml
git -C "$tmp/server" commit --allow-empty -qm local-commit
expect_failure
assert_not_called 'build --pull'
echo 'HomeCMS deployment tests passed.'
