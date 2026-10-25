# Offline Go dependencies for managed Linux agents

Managed Linux agents run Go with `GOPROXY=off` and per-agent writable
`GOCACHE=/tmp/cache`. A compiled build cache does **not** replace Go module
sources. `GOMODCACHE=/tmp/go/pkg/mod` can instead be supplied from a **separate,
operator-provisioned, verified staging directory**, mounted read-only by
Bubblewrap. This feature is disabled unless explicitly configured.

## Trusted host provisioning

Run these commands **outside the managed-agent sandbox**, in an approved
operator shell. The example destination is deliberately separate from
`$HOME/.cm`, SSH credentials, the workspace, and other application caches:

```sh
STAGE=/srv/codemcp/agent-go-modcache
install -d -m 0700 "$STAGE"
cd /path/to/approved/codemcp/workspace
GOMODCACHE="$STAGE" GOPROXY=https://proxy.golang.org GOSUMDB=sum.golang.org GOTOOLCHAIN=local go mod download
GOMODCACHE="$STAGE" GOPROXY=off GOTOOLCHAIN=local go mod verify
# Freeze directory permissions after Go has finished writing the cache.
find "$STAGE" -exec chmod go-w {} +
printf 'codemcp-go-modcache-v1\n' > "$STAGE/.codemcp-go-modcache-ready"
chmod 0600 "$STAGE/.codemcp-go-modcache-ready"
```

Use the project's trusted `go.mod` and `go.sum`, check `go mod verify` exits
successfully, and only then publish the readiness marker. For private modules,
use a separately reviewed trusted download/provenance policy rather than
disabling verification. Never run networked provisioning under agent authority.
Provisioning another module graph must invalidate the marker until the new
tree is verified. Do not populate the stage with unrelated private modules.

Set **`CM_AGENT_GO_MODCACHE_STAGING=/srv/codemcp/agent-go-modcache` in the
trusted CodeMCP service process environment**, then restart the service.
Workspace `config.json`, shell command environment and user-supplied
`GOMODCACHE` do not authorize the mount. The stage must be an absolute,
non-symlinked private directory with a Go `cache/download` metadata tree. The
runtime rejects protected host paths, symlinks, hardlinks, special files,
group/world-writable directories, and oversized trees before binding only
that exact staging directory at `/tmp/go/pkg/mod`.

Agent-side usage remains unchanged:

```sh
GOPROXY=off go test ./internal/runtime/shell -count=1
```

Trusted **host** builds use Go's operating-system cache by default, separate
from protected `~/.cm` control-plane state. Explicit `GOCACHE` overrides must
not point into that state when invoked through MCP shell tools. Agents do not
receive host configuration secrets. If dependencies are missing, Go fails
offline rather than downloading from the network.

## Limitations and verification

The staging marker is an **operator completion assertion**, not a signature
or a replacement for `go.mod`/`go.sum` integrity verification. The service
does not download or sign modules. The trusted service account can still
mutate the stage, so the operator must freeze or exclusively own it while
agents are using it. The sandbox mounts it read-only, preventing agent writes.

Tests provide an isolated synthetic module proxy/cache, perform an offline
`go mod verify`, and compile that module inside real Bubblewrap with network
unshared. This verifies the mount transport and Go resolution, **not** the
full CodeMCP package regression. Full package tests require all pinned real
modules, including `golang.org/x/sys v0.48.0`, in the verified staging tree.

Future managed-assets lifecycle work should automate prefetch, integrity
provenance, versioned immutable snapshots and scoped module selection instead
of requiring an operator-managed stage.
