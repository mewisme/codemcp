.DEFAULT_GOAL := help

GO ?= go
PNPM ?= pnpm
NODE ?= node
GIT ?= git
ARGS ?=
BINARY ?= dist/cm
LOCAL_TELEMETRY_ENDPOINT ?=
LOCAL_ATTRIBUTION_EMAIL ?=
LOCAL_LDFLAGS = $(strip $(if $(strip $(LOCAL_TELEMETRY_ENDPOINT)),-X go.mewis.me/codemcp/internal/telemetry/product.Endpoint=$(LOCAL_TELEMETRY_ENDPOINT),) $(if $(strip $(LOCAL_ATTRIBUTION_EMAIL)),-X go.mewis.me/codemcp/internal/attribution.VerifiedEmail=$(LOCAL_ATTRIBUTION_EMAIL),))
CM_ABSOLUTE_PATH = $(if $(filter /%,$(1)),$(1),$(CURDIR)/$(1))
CM_GO_ENV = $(if $(strip $(GOCACHE)),,$(if $(strip $(CM_GOCACHE)),GOCACHE="$(call CM_ABSOLUTE_PATH,$(CM_GOCACHE))"))
RACE_PACKAGES = ./internal/app ./internal/checkpoint ./internal/runtime/... ./internal/service ./internal/state ./internal/telegram/... ./internal/tools ./internal/workspace/...

CM = $(CM_GO_ENV) $(GO) run -ldflags "$(LOCAL_LDFLAGS)" .
FRONTEND_BUILD = $(PNPM) --dir desktop build:embedded
EMBED ?= 0
CM_OPTIONAL_FRONTEND = $(if $(filter 1 true yes,$(EMBED)),$(FRONTEND_BUILD),@:)

CM_COMMANDS = install upgrade init uninit down logs request llm tui config auth tools execution process workspace skills prompt upstream mcp tunnel http permissions shell notification telemetry telegram integration status health network activity doctor agent completion version service runtime transport find
CM_FRONTEND_COMMANDS = up restart serve
CM_PASSTHROUGH_TARGETS = run $(CM_COMMANDS) $(CM_FRONTEND_COMMANDS)
CM_DEVELOPER_TARGETS = help bootstrap frontend-build check test test-race test-installer build frontend-dev desktop-dev generate check-generated check-cli-catalog install-local release-smoke release-smoke-runtime security-gosec security-baseline
CM_KNOWN_TARGETS = $(CM_DEVELOPER_TARGETS) $(CM_PASSTHROUGH_TARGETS)
CM_PRIMARY_GOAL := $(firstword $(MAKECMDGOALS))
CM_FORWARDING := $(filter $(CM_PRIMARY_GOAL),$(CM_PASSTHROUGH_TARGETS))
CM_POSITIONAL_GOALS = $(wordlist 2,$(words $(MAKECMDGOALS)),$(MAKECMDGOALS))
CM_QUOTE = '$(subst ','"'"',$(1))'
CM_POSITIONAL_ARGS = $(foreach arg,$(CM_POSITIONAL_GOALS),$(call CM_QUOTE,$(arg)))
CM_EFFECTIVE_ARGS = $(strip $(CM_POSITIONAL_ARGS) $(ARGS))

.PHONY: $(CM_DEVELOPER_TARGETS) run $(CM_COMMANDS) $(CM_FRONTEND_COMMANDS)

ifeq ($(CM_FORWARDING),)

help:
	@printf '%s\n' \
		'CodeMCP developer targets:' \
		'  bootstrap      Install deterministic frontend dependencies' \
		'  frontend-build Build embedded frontend assets' \
		'  check          Run fast local quality checks' \
		'  test           Run the full Go test suite with isolated config' \
		'  test-race      Run race-sensitive Go packages with isolated config' \
		'  test-installer Validate the Unix installer contract' \
		'  build          Build local dist/cm' \
		'  release-smoke-runtime  Check isolated MCP lifecycle without managed installation' \
		'  generate       Regenerate product presentation and CLI catalog output' \
		'  check-generated Verify committed generated presentation and CLI output' \
		'  check-cli-catalog Verify generated CLI catalog against Cobra source' \
		'  install-local  Build/install source locally; pass ARGS="..."' \
		'  release-smoke  Run built-binary smoke; override BINARY=path' \
		'  security-gosec Check the canonical gosec baseline' \
		'  security-baseline Regenerate the gosec baseline intentionally' \
		'  run            Run CodeMCP using Go; pass ARGS="..."' \
		'  Windows        powershell -File scripts/dev/run.ps1 [cm args]' \
		'  up|restart     Manage the runtime using Go' \
		'  serve          Serve CodeMCP in foreground using Go' \
		'  desktop-dev    Run Tauri Desktop in dev mode on Windows (Vite HMR, Rust rebuild, Go runtime built from this checkout)' \
		'  EMBED=1        Build embedded frontend first (run/up/restart/serve/build/check/test/test-race)' \
		'  <cm-command>   Run any other public cm command' \
		'                  positional subcommands/args are forwarded directly' \
		'                  use ARGS="..." for flags or complex shell quoting' \
		'                  install upgrade init uninit down logs request llm tui config auth' \
		'                  tools execution process workspace skills prompt upstream mcp tunnel' \
		'                  http permissions shell notification telemetry telegram integration' \
		'                  status health network activity doctor agent completion version' \
		'                  runtime transport find' \
		'  frontend-dev   Run the Telegram Mini App Vite development server'

bootstrap:
	$(PNPM) --dir desktop install --frozen-lockfile

frontend-build:
	$(FRONTEND_BUILD)

check:
	$(CM_OPTIONAL_FRONTEND)
	./scripts/dev/check.sh

test:
	$(CM_OPTIONAL_FRONTEND)
	@tmp=$$(mktemp -d) || exit 1; status=0; \
	CM_CONFIG_DIR="$$tmp" $(GO) test -count=1 ./... || status=$$?; \
	rm -rf "$$tmp"; exit $$status

test-race:
	$(CM_OPTIONAL_FRONTEND)
	@tmp=$$(mktemp -d) || exit 1; status=0; \
	CM_CONFIG_DIR="$$tmp" $(GO) test -count=1 -race $(RACE_PACKAGES) || status=$$?; \
	rm -rf "$$tmp"; exit $$status

test-installer:
	sh scripts/installer/test-unix.sh

build:
	$(CM_OPTIONAL_FRONTEND)
	mkdir -p dist
	$(CM_GO_ENV) $(GO) build -trimpath -ldflags "$(LOCAL_LDFLAGS)" -o dist/cm .

generate:
	$(GO) generate ./internal/productadapter
	$(GO) run ./internal/cli/cmd/cataloggen -output internal/commandcatalog/manifest.gen.json.gz
	$(GO) run ./cmd/desktopcoverage -write

check-cli-catalog:
	$(GO) test -count=1 -run '^TestGeneratedCommandCatalogBytesMatchExporter$$' ./internal/cli

check-generated: check-cli-catalog
	$(GO) generate ./internal/productadapter
	$(GIT) diff --exit-code -- desktop/src/lib/operation-presentation.generated.ts
	$(GO) run ./cmd/desktopcoverage -check

install-local:
	$(NODE) scripts/dev/install-local.mjs $(if $(filter 1 true yes,$(EMBED)),--embed) $(ARGS)

release-smoke:
	$(NODE) scripts/release/smoke.mjs $(BINARY)

release-smoke-runtime:
	$(NODE) scripts/release/smoke.mjs $(BINARY) --runtime-only

security-gosec:
	$(NODE) scripts/ci/security/gosec-baseline.mjs

security-baseline:
	$(NODE) scripts/ci/security/gosec-baseline.mjs --update

frontend-dev:
	$(PNPM) --dir desktop dev:mini-app

desktop-dev: export CODEMCP_DESKTOP_NATIVE_DEV_ROOT := $(CURDIR)
desktop-dev:
	$(PNPM) --dir desktop native:dev

endif

run:
	$(if $(filter $@,$(CM_PRIMARY_GOAL)),$(CM_OPTIONAL_FRONTEND) && $(CM) $(CM_EFFECTIVE_ARGS),@:)

$(CM_FRONTEND_COMMANDS):
	$(if $(filter $@,$(CM_PRIMARY_GOAL)),$(CM_OPTIONAL_FRONTEND) && $(CM) $@ $(CM_EFFECTIVE_ARGS),@:)

$(CM_COMMANDS):
	$(if $(filter $@,$(CM_PRIMARY_GOAL)),$(CM) $@ $(CM_EFFECTIVE_ARGS),@:)

ifneq ($(CM_FORWARDING),)

$(CM_DEVELOPER_TARGETS):
	@:

%:
	@:

endif
