#!/bin/sh
set -eu

root="$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)"
installer="$root/install.sh"

sh -n "$installer"

if grep -q 'INSTALL_ALLOW_CHECKSUM_ONLY' "$installer"; then
	echo 'Unix installer still exposes the obsolete checksum-only opt-in.' >&2
	exit 1
fi
if ! grep -Fq 'linux/amd64) verifier_sha256=' "$installer" ||
	! grep -Fq 'linux/arm64) verifier_sha256=' "$installer" ||
	! grep -Fq 'darwin/amd64) verifier_sha256=' "$installer"; then
	echo 'Unix installer supported release platform guard drifted.' >&2
	exit 1
fi
if grep -Fq 'darwin/arm64)' "$installer"; then
	echo 'Unix installer still accepts unsupported darwin/arm64 releases.' >&2
	exit 1
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

case "$(uname -s)" in
	Darwin) os=darwin ;;
	Linux) os=linux ;;
	*) echo 'skip: unsupported test host OS'; exit 0 ;;
esac
case "$(uname -m)" in
	arm64|aarch64) arch=arm64 ;;
	x86_64|amd64) arch=amd64 ;;
	*) echo 'skip: unsupported test host architecture'; exit 0 ;;
esac

version=v9.9.9
contract="$(cd "$root" && go run ./scripts/installer/release-layout-contract --os "$os" --arch "$arch")"
contract_value() {
	printf '%s\n' "$contract" | awk -F= -v key="$1" '$1 == key { sub(/^[^=]*=/, ""); print; exit }'
}
asset="$(contract_value asset)"
binary_name="$(contract_value binary)"
checksum_name="$(contract_value checksum)"
signature_name="$(contract_value signature)"
[ "$binary_name" = "cm" ] || {
	echo "canonical release contract returned unexpected Unix binary '$binary_name'." >&2
	exit 1
}
if [ -z "$asset" ] || [ -z "$checksum_name" ] || [ -z "$signature_name" ]; then
	echo 'canonical release contract is incomplete.' >&2
	exit 1
fi
archive="$tmp/$asset"
(
	cd "$root"
	go run ./scripts/installer/archive-fixture --format tar --case valid --output "$archive"
)

archive_hash() {
	path="$1"
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$path" | awk '{print $1}'
	else
		shasum -a 256 "$path" | awk '{print $1}'
	fi
}
if command -v sha256sum >/dev/null 2>&1; then
	hash="$(archive_hash "$archive")"
elif command -v shasum >/dev/null 2>&1; then
	hash="$(archive_hash "$archive")"
else
	echo 'skip: no SHA-256 utility available for installer policy test'
	exit 0
fi
checksums="$tmp/$checksum_name"
printf '%s  %s\n' "$hash" "$asset" >"$checksums"
signature="$tmp/$signature_name"
printf '{}\n' >"$signature"
verifier_asset="codemcp_verify_${os}_${arch}"
verifier_fixture="$tmp/$verifier_asset"
cat >"$verifier_fixture" <<'EOF'
#!/bin/sh
[ "$#" -eq 6 ] || exit 1
[ "$1" = --checksums ] && [ "$(basename "$2")" = "$TEST_CHECKSUM_NAME" ] || exit 1
[ "$3" = --bundle ] && [ "$(basename "$4")" = "$TEST_SIGNATURE_NAME" ] || exit 1
[ "$5" = --version ] && [ "$6" = "$TEST_EXPECT_VERSION" ] || exit 1
[ -s "$4" ] || exit 1
[ "${TEST_VERIFIER_REJECT:-0}" != 1 ]
EOF
chmod +x "$verifier_fixture"
verifier_hash="$(archive_hash "$verifier_fixture")"
# Give the mocked verifier an isolated test-only pin; never modify production pins.
production_pin="$(awk -v name="$verifier_asset" '$2 == name { print $1 }' "$root/scripts/release/bootstrap-verifier.sha256")"
[ "${#production_pin}" -eq 64 ] || { echo 'Missing production bootstrap SHA-256 pin.' >&2; exit 1; }
test_installer="$tmp/install-pinned.sh"
sed "s/$production_pin/$verifier_hash/" "$installer" >"$test_installer"

make_fake_path() {
	fakebin="$1"
	mkdir -p "$fakebin"
	for command_name in uname mktemp rm awk tar sed head mkdir chmod cp gzip wc tr dd basename; do
		command_path="$(command -v "$command_name")"
		ln -sf "$command_path" "$fakebin/$command_name"
	done
	if command -v sha256sum >/dev/null 2>&1; then
		ln -sf "$(command -v sha256sum)" "$fakebin/sha256sum"
	else
		ln -sf "$(command -v shasum)" "$fakebin/shasum"
	fi
	cat >"$fakebin/curl" <<'EOF'
#!/bin/sh
set -eu
out=''
url=''
while [ "$#" -gt 0 ]; do
	case "$1" in
		-o) shift; out="$1" ;;
		http://*|https://*) url="$1" ;;
	esac
	shift
done
[ -n "$url" ] || exit 2
[ -z "${TEST_REQUEST_LOG:-}" ] || printf '%s\n' "$url" >>"$TEST_REQUEST_LOG"
case "$url" in
	*/releases/latest)
		[ -n "${TEST_LATEST_VERSION:-}" ] || exit 22
		printf 'https://github.com/mewisme/codemcp/releases/tag/%s' "$TEST_LATEST_VERSION"
		exit 0
		;;
esac
[ -n "$out" ] || exit 2
case "$url" in
	*/"$TEST_FIXTURE_ASSET") cp "$TEST_FIXTURE_ARCHIVE" "$out" ;;
	*/"$TEST_CHECKSUM_NAME") cp "$TEST_FIXTURE_CHECKSUMS" "$out" ;;
	*/"$TEST_SIGNATURE_NAME") [ -n "${TEST_SIGNATURE_REQUEST_MARKER:-}" ] && : >"$TEST_SIGNATURE_REQUEST_MARKER"; cp "$TEST_FIXTURE_SIGNATURE" "$out" ;;
	*/"$TEST_VERIFIER_ASSET") [ "${TEST_VERIFIER_DOWNLOAD_FAIL:-0}" != 1 ] || exit 22; cp "${TEST_VERIFIER_FILE:-$TEST_VERIFIER_FIXTURE}" "$out" ;;
	*) exit 22 ;;
esac
EOF
	chmod +x "$fakebin/curl"
}

run_fallback_case() {
	mode="$1"
	fakebin="$tmp/bin-$mode"
	make_fake_path "$fakebin"
	marker="$tmp/installed-$mode"
	log="$tmp/install-$mode.log"
	signature_marker="$tmp/signature-requested-$mode"
	case "$mode" in
		verifier-download) download_fail=1; reject=0; verifier_file="$verifier_fixture"; sig_file="$signature" ;;
		verifier-mismatch) download_fail=0; reject=0; verifier_file="$tmp/bad-verifier"; sig_file="$signature"; printf 'tampered\n' >"$verifier_file" ;;
		missing-bundle) download_fail=0; reject=0; verifier_file="$verifier_fixture"; sig_file="$tmp/nonexistent-bundle" ;;
		empty-bundle) download_fail=0; reject=0; verifier_file="$verifier_fixture"; sig_file="$tmp/empty-bundle"; : >"$sig_file" ;;
		verifier-reject) download_fail=0; reject=1; verifier_file="$verifier_fixture"; sig_file="$signature" ;;
	esac
	if PATH="$fakebin" \
		HOME="$tmp/home-$mode" \
		CM_VERSION="$version" \
		CM_INSTALL_DIR="$tmp/home-$mode/.cm" \
		CM_BIN_DIR="$tmp/home-$mode/bin" \
		TEST_FIXTURE_ARCHIVE="$archive" \
		TEST_FIXTURE_CHECKSUMS="$checksums" \
		TEST_FIXTURE_SIGNATURE="$sig_file" \
	TEST_FIXTURE_ASSET="$asset" \
		TEST_CHECKSUM_NAME="$checksum_name" \
		TEST_SIGNATURE_NAME="$signature_name" \
		TEST_SIGNATURE_REQUEST_MARKER="$signature_marker" \
		TEST_VERIFIER_ASSET="$verifier_asset" \
		TEST_VERIFIER_FIXTURE="$verifier_fixture" \
		TEST_VERIFIER_FILE="$verifier_file" \
		TEST_VERIFIER_DOWNLOAD_FAIL="$download_fail" \
		TEST_VERIFIER_REJECT="$reject" \
		TEST_EXPECT_CHECKSUMS="$checksums" \
		TEST_EXPECT_SIGNATURE="$sig_file" \
		TEST_EXPECT_VERSION="$version" \
		TEST_INSTALL_MARKER="$marker" \
		/bin/sh "$test_installer" >"$log" 2>&1; then
		echo "Unix installer accepted $mode bootstrap failure." >&2
		cat "$log" >&2
		exit 1
	fi
	[ ! -f "$marker" ] || {
		echo "Unix installer executed untrusted binary after $mode bootstrap failure." >&2
		cat "$log" >&2
		exit 1
	}
	case "$mode" in
		verifier-download) grep -q 'verifier download failed' "$log" ;;
		verifier-mismatch) grep -q 'trusted verifier SHA-256 mismatch' "$log" ;;
		missing-bundle) grep -q 'signature bundle download failed' "$log" ;;
		empty-bundle) grep -q 'missing or empty signature bundle' "$log" ;;
		verifier-reject) grep -q 'trusted Sigstore verifier rejected' "$log" ;;
	esac || { cat "$log" >&2; exit 1; }
}

run_fallback_case verifier-download
run_fallback_case verifier-mismatch
run_fallback_case missing-bundle
run_fallback_case empty-bundle
run_fallback_case verifier-reject

# An invalid/missing pin must not fetch or execute an untrusted verifier.
unconfigured_test_installer="$tmp/install-unconfigured.sh"
sed "s/$production_pin/UNCONFIGURED_PIN/" "$installer" > "$unconfigured_test_installer"
unconfigured_fakebin="$tmp/bin-unconfigured"
make_fake_path "$unconfigured_fakebin"
unconfigured_log="$tmp/install-unconfigured.log"
unconfigured_requests="$tmp/requests-unconfigured.log"
if PATH="$unconfigured_fakebin" \
	HOME="$tmp/home-unconfigured" \
	CM_VERSION="$version" \
	CM_INSTALL_DIR="$tmp/home-unconfigured/.cm" \
	CM_BIN_DIR="$tmp/home-unconfigured/bin" \
	TEST_FIXTURE_ARCHIVE="$archive" \
	TEST_FIXTURE_CHECKSUMS="$checksums" \
	TEST_FIXTURE_SIGNATURE="$signature" \
	TEST_FIXTURE_ASSET="$asset" \
	TEST_CHECKSUM_NAME="$checksum_name" \
	TEST_SIGNATURE_NAME="$signature_name" \
	TEST_VERIFIER_ASSET="$verifier_asset" \
	TEST_VERIFIER_FIXTURE="$verifier_fixture" \
	TEST_REQUEST_LOG="$unconfigured_requests" \
	TEST_INSTALL_MARKER="$tmp/installed-unconfigured" \
	/bin/sh "$unconfigured_test_installer" >"$unconfigured_log" 2>&1; then
	echo 'Unix installer accepted an invalid bootstrap verifier pin.' >&2
	exit 1
fi
grep -q 'trusted SHA-256 pin is not configured' "$unconfigured_log" || {
	echo 'Unix installer did not fail closed for the placeholder verifier pin.' >&2
	cat "$unconfigured_log" >&2
	exit 1
}
if grep -Fq "/$verifier_asset" "$unconfigured_requests"; then
	echo 'Unix installer downloaded verifier before validating its trusted pin.' >&2
	exit 1
fi

env_fakebin="$tmp/bin-install-env"
make_fake_path "$env_fakebin"
env_marker="$tmp/install-env-value"
env_install_marker="$tmp/installed-env"
env_log="$tmp/install-env.log"
if ! PATH="$env_fakebin" \
	HOME="$tmp/home-env" \
	CM_VERSION="$version" \
	CM_INSTALL_DIR="$tmp/home-env/.cm" \
	CM_BIN_DIR="$tmp/home-env/bin" \
	CM_INSTALL_INTEGRATIONS=0 \
	TEST_FIXTURE_ARCHIVE="$archive" \
	TEST_FIXTURE_CHECKSUMS="$checksums" \
	TEST_FIXTURE_SIGNATURE="$signature" \
	TEST_VERIFIER_ASSET="$verifier_asset" \
	TEST_VERIFIER_FIXTURE="$verifier_fixture" \
	TEST_EXPECT_CHECKSUMS="$checksums" \
	TEST_EXPECT_SIGNATURE="$signature" \
	TEST_EXPECT_VERSION="$version" \
	TEST_FIXTURE_ASSET="$asset" \
	TEST_CHECKSUM_NAME="$checksum_name" \
	TEST_SIGNATURE_NAME="$signature_name" \
	TEST_INSTALL_ENV_MARKER="$env_marker" \
	TEST_INSTALL_MARKER="$env_install_marker" \
	/bin/sh "$test_installer" >"$env_log" 2>&1; then
	echo 'Unix installer failed while preserving CM_INSTALL_INTEGRATIONS.' >&2
	cat "$env_log" >&2
	exit 1
fi
[ -f "$env_install_marker" ] || {
	echo 'Unix installer did not invoke cm install during env pass-through test.' >&2
	exit 1
}
[ "$(cat "$env_marker")" = 0 ] || {
	echo 'Unix installer did not preserve CM_INSTALL_INTEGRATIONS=0 to cm install.' >&2
	cat "$env_log" >&2
	exit 1
}

default_env_fakebin="$tmp/bin-install-env-default"
make_fake_path "$default_env_fakebin"
default_env_marker="$tmp/install-env-default-value"
default_env_install_marker="$tmp/installed-env-default"
default_env_log="$tmp/install-env-default.log"
if ! env -u CM_INSTALL_INTEGRATIONS PATH="$default_env_fakebin" \
	HOME="$tmp/home-env-default" \
	CM_VERSION="$version" \
	CM_INSTALL_DIR="$tmp/home-env-default/.cm" \
	CM_BIN_DIR="$tmp/home-env-default/bin" \
	TEST_FIXTURE_ARCHIVE="$archive" \
	TEST_FIXTURE_CHECKSUMS="$checksums" \
	TEST_FIXTURE_SIGNATURE="$signature" \
	TEST_VERIFIER_ASSET="$verifier_asset" \
	TEST_VERIFIER_FIXTURE="$verifier_fixture" \
	TEST_EXPECT_CHECKSUMS="$checksums" \
	TEST_EXPECT_SIGNATURE="$signature" \
	TEST_EXPECT_VERSION="$version" \
	TEST_FIXTURE_ASSET="$asset" \
	TEST_CHECKSUM_NAME="$checksum_name" \
	TEST_SIGNATURE_NAME="$signature_name" \
	TEST_INSTALL_ENV_MARKER="$default_env_marker" \
	TEST_INSTALL_MARKER="$default_env_install_marker" \
	/bin/sh "$test_installer" >"$default_env_log" 2>&1; then
	echo 'Unix installer failed during default integration-env pass-through test.' >&2
	cat "$default_env_log" >&2
	exit 1
fi
[ "$(cat "$default_env_marker")" = '<unset>' ] || {
	echo 'Unix installer invented CM_INSTALL_INTEGRATIONS when it was not supplied.' >&2
	cat "$default_env_log" >&2
	exit 1
}

large_archive="$tmp/large-$asset"
(
	cd "$root"
	go run ./scripts/installer/archive-fixture --format tar --case valid-large --output "$large_archive"
)
large_checksums="$tmp/large-$checksum_name"
printf '%s  %s\n' "$(archive_hash "$large_archive")" "$asset" >"$large_checksums"
large_fakebin="$tmp/bin-large"
make_fake_path "$large_fakebin"
large_marker="$tmp/installed-large"
large_log="$tmp/install-large.log"
if ! PATH="$large_fakebin" \
	HOME="$tmp/home-large" \
	CM_VERSION="$version" \
	CM_INSTALL_DIR="$tmp/home-large/.cm" \
	CM_BIN_DIR="$tmp/home-large/bin" \
	TEST_FIXTURE_ARCHIVE="$large_archive" \
	TEST_FIXTURE_CHECKSUMS="$large_checksums" \
	TEST_FIXTURE_SIGNATURE="$signature" \
	TEST_VERIFIER_ASSET="$verifier_asset" \
	TEST_VERIFIER_FIXTURE="$verifier_fixture" \
	TEST_EXPECT_CHECKSUMS="$checksums" \
	TEST_EXPECT_SIGNATURE="$signature" \
	TEST_EXPECT_VERSION="$version" \
	TEST_FIXTURE_ASSET="$asset" \
	TEST_CHECKSUM_NAME="$checksum_name" \
	TEST_SIGNATURE_NAME="$signature_name" \
	TEST_INSTALL_MARKER="$large_marker" \
	/bin/sh "$test_installer" >"$large_log" 2>&1; then
	echo 'Unix installer truncated or rejected a valid large release binary.' >&2
	cat "$large_log" >&2
	exit 1
fi
[ -f "$large_marker" ] || {
	echo 'Unix installer did not execute the complete large release binary.' >&2
	cat "$large_log" >&2
	exit 1
}

startup_fakebin="$tmp/bin-startup-failure"
make_fake_path "$startup_fakebin"
startup_marker="$tmp/installed-startup-failure"
startup_log="$tmp/install-startup-failure.log"
if PATH="$startup_fakebin" \
	HOME="$tmp/home-startup-failure" \
	CM_VERSION="$version" \
	CM_INSTALL_DIR="$tmp/home-startup-failure/.cm" \
	CM_BIN_DIR="$tmp/home-startup-failure/bin" \
	TEST_FIXTURE_ARCHIVE="$archive" \
	TEST_FIXTURE_CHECKSUMS="$checksums" \
	TEST_FIXTURE_SIGNATURE="$signature" \
	TEST_VERIFIER_ASSET="$verifier_asset" \
	TEST_VERIFIER_FIXTURE="$verifier_fixture" \
	TEST_EXPECT_CHECKSUMS="$checksums" \
	TEST_EXPECT_SIGNATURE="$signature" \
	TEST_EXPECT_VERSION="$version" \
	TEST_FIXTURE_ASSET="$asset" \
	TEST_CHECKSUM_NAME="$checksum_name" \
	TEST_SIGNATURE_NAME="$signature_name" \
	TEST_STARTUP_EXIT=139 \
	TEST_INSTALL_MARKER="$startup_marker" \
	/bin/sh "$test_installer" >"$startup_log" 2>&1; then
	echo 'Unix installer accepted a release binary that failed its startup self-check.' >&2
	exit 1
fi
grep -q 'startup self-check (exit 139)' "$startup_log" || {
	echo 'Unix installer did not report the startup self-check failure.' >&2
	cat "$startup_log" >&2
	exit 1
}
grep -q 'SIGSEGV (signal 11)' "$startup_log" || {
	echo 'Unix installer did not explain the startup signal.' >&2
	cat "$startup_log" >&2
	exit 1
}
[ ! -e "$startup_marker" ] || {
	echo 'Unix installer continued into installation after startup preflight failure.' >&2
	exit 1
}

latest_fakebin="$tmp/bin-latest"
make_fake_path "$latest_fakebin"
latest_marker="$tmp/installed-latest"
latest_log="$tmp/install-latest.log"
latest_requests="$tmp/requests-latest.log"
if ! PATH="$latest_fakebin" \
	HOME="$tmp/home-latest" \
	CM_INSTALL_DIR="$tmp/home-latest/.cm" \
	CM_BIN_DIR="$tmp/home-latest/bin" \
	TEST_LATEST_VERSION="$version" \
	TEST_REQUEST_LOG="$latest_requests" \
	TEST_FIXTURE_ARCHIVE="$archive" \
	TEST_FIXTURE_CHECKSUMS="$checksums" \
	TEST_FIXTURE_SIGNATURE="$signature" \
	TEST_VERIFIER_ASSET="$verifier_asset" \
	TEST_VERIFIER_FIXTURE="$verifier_fixture" \
	TEST_EXPECT_CHECKSUMS="$checksums" \
	TEST_EXPECT_SIGNATURE="$signature" \
	TEST_EXPECT_VERSION="$version" \
	TEST_FIXTURE_ASSET="$asset" \
	TEST_CHECKSUM_NAME="$checksum_name" \
	TEST_SIGNATURE_NAME="$signature_name" \
	TEST_INSTALL_MARKER="$latest_marker" \
	/bin/sh "$test_installer" >"$latest_log" 2>&1; then
	echo 'Unix installer failed while resolving latest release.' >&2
	cat "$latest_log" >&2
	exit 1
fi
[ -f "$latest_marker" ] || {
	echo 'Unix installer did not complete after resolving latest release.' >&2
	exit 1
}
grep -Fxq "https://github.com/mewisme/codemcp/releases/download/$version/$asset" "$latest_requests" || {
	echo 'Unix installer did not pin resolved latest tag for archive download.' >&2
	cat "$latest_requests" >&2
	exit 1
}
if grep -q '/releases/latest/download/' "$latest_requests"; then
	echo 'Unix installer used a moving latest artifact URL after tag resolution.' >&2
	exit 1
fi

bad_checksums="$tmp/bad-$checksum_name"
printf '%064d  %s\n' 0 "$asset" >"$bad_checksums"
checksum_marker="$tmp/signature-requested-after-bad-checksum"
checksum_log="$tmp/install-bad-checksum.log"
checksum_fakebin="$tmp/bin-bad-checksum"
make_fake_path "$checksum_fakebin"
if PATH="$checksum_fakebin" \
	HOME="$tmp/home-bad-checksum" \
	CM_VERSION="$version" \
	CM_INSTALL_DIR="$tmp/home-bad-checksum/.cm" \
	CM_BIN_DIR="$tmp/home-bad-checksum/bin" \
	TEST_FIXTURE_ARCHIVE="$archive" \
	TEST_FIXTURE_CHECKSUMS="$bad_checksums" \
	TEST_FIXTURE_SIGNATURE="$signature" \
	TEST_VERIFIER_ASSET="$verifier_asset" \
	TEST_VERIFIER_FIXTURE="$verifier_fixture" \
	TEST_EXPECT_CHECKSUMS="$checksums" \
	TEST_EXPECT_SIGNATURE="$signature" \
	TEST_EXPECT_VERSION="$version" \
	TEST_FIXTURE_ASSET="$asset" \
	TEST_CHECKSUM_NAME="$checksum_name" \
	TEST_SIGNATURE_NAME="$signature_name" \
	TEST_SIGNATURE_REQUEST_MARKER="$checksum_marker" \
	TEST_INSTALL_MARKER="$tmp/installed-bad-checksum" \
	/bin/sh "$test_installer" >"$checksum_log" 2>&1; then
	echo 'Unix installer accepted an invalid SHA-256 checksum.' >&2
	exit 1
fi
grep -q 'checksum verification failed' "$checksum_log" || {
	echo 'Unix installer did not report checksum verification failure.' >&2
	cat "$checksum_log" >&2
	exit 1
}
[ ! -e "$checksum_marker" ] || {
	echo 'Unix installer attempted optional signature verification before mandatory checksum succeeded.' >&2
	exit 1
}

run_unsafe_archive_case() {
	fixture_case="$1"
	case_archive="$tmp/$fixture_case-$asset"
	(
		cd "$root"
		go run ./scripts/installer/archive-fixture --format tar --case "$fixture_case" --output "$case_archive"
	)
	case_checksums="$tmp/$fixture_case-$checksum_name"
	printf '%s  %s\n' "$(archive_hash "$case_archive")" "$asset" >"$case_checksums"
	case_marker="$tmp/installed-unsafe-$fixture_case"
	case_log="$tmp/install-unsafe-$fixture_case.log"
	case_fakebin="$tmp/bin-unsafe-$fixture_case"
	case_install_root="$tmp/home-unsafe-$fixture_case/.cm"
	mkdir -p "$case_install_root/current"
	printf 'existing-canonical-install\n' >"$case_install_root/current/cm"
	make_fake_path "$case_fakebin"
	if PATH="$case_fakebin" \
		HOME="$tmp/home-unsafe-$fixture_case" \
		CM_VERSION="$version" \
		CM_INSTALL_DIR="$case_install_root" \
		CM_BIN_DIR="$tmp/home-unsafe-$fixture_case/bin" \
		TEST_FIXTURE_ARCHIVE="$case_archive" \
		TEST_FIXTURE_CHECKSUMS="$case_checksums" \
		TEST_FIXTURE_SIGNATURE="$signature" \
		TEST_VERIFIER_ASSET="$verifier_asset" \
		TEST_VERIFIER_FIXTURE="$verifier_fixture" \
		TEST_EXPECT_CHECKSUMS="$checksums" \
		TEST_EXPECT_SIGNATURE="$signature" \
		TEST_EXPECT_VERSION="$version" \
		TEST_FIXTURE_ASSET="$asset" \
		TEST_CHECKSUM_NAME="$checksum_name" \
		TEST_SIGNATURE_NAME="$signature_name" \
		TEST_INSTALL_MARKER="$case_marker" \
		/bin/sh "$test_installer" >"$case_log" 2>&1; then
		echo "Unix installer accepted unsafe archive fixture '$fixture_case'." >&2
		cat "$case_log" >&2
		exit 1
	fi
	[ ! -e "$case_marker" ] || {
		echo "Unix installer invoked the downloaded binary for unsafe fixture '$fixture_case'." >&2
		exit 1
	}
	grep -qx 'existing-canonical-install' "$case_install_root/current/cm" || {
		echo "Unix bootstrap failure modified the existing canonical install for fixture '$fixture_case'." >&2
		exit 1
	}
}

for fixture_case in traversal absolute drive duplicate missing symlink nonregular empty aliased; do
	run_unsafe_archive_case "$fixture_case"
done

# Assertions intentionally match literal shell source.
# shellcheck disable=SC2016
grep -Fq 'asset="${PACKAGE_NAME}_${os}_${arch}.tar.gz"' "$installer" || {
	echo 'Unix installer asset naming formula drifted from the stable release contract.' >&2
	exit 1
}
# shellcheck disable=SC2016
grep -Fq 'url="https://github.com/$REPO/releases/download/$version/$asset"' "$installer" || {
	echo 'Unix installer no longer pins archive downloads to the resolved release tag.' >&2
	exit 1
}
if grep -Fq '/releases/latest/download/' "$installer"; then
	echo 'Unix installer must resolve latest to a tag before downloading an artifact.' >&2
	exit 1
fi
# Assertions intentionally match literal shell source.
# shellcheck disable=SC2016
if grep -Fq 'rm -rf "$INSTALL_DIR"' "$installer"; then
	echo 'Unix installer uninstall still recursively removes the shared CodeMCP root.' >&2
	exit 1
fi
# Assertions intentionally match literal shell source.
# shellcheck disable=SC2016
grep -Fq '"$candidate" _service uninstall' "$installer" || {
	echo 'Unix installer uninstall does not delegate ownership checks to cm uninstall.' >&2
	exit 1
}
# Assertions intentionally match literal shell source.
# shellcheck disable=SC2016
grep -Fq 'refusing to remove shared state under $INSTALL_DIR automatically' "$installer" || {
	echo 'Unix installer uninstall is missing the fail-closed shared-state guard.' >&2
	exit 1
}

echo 'Unix installer verification-policy tests passed.'
