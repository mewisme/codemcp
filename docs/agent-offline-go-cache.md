# Go module caches for native CodeMCP agents

CodeMCP no longer runs a built-in Bubblewrap sandbox or mounts an
operator-provisioned Go module staging tree. Go commands use native host
toolchains only when an operator explicitly authorizes the trusted `host`
execution mode. The default `sandbox` mode denies untrusted native execution
until independently verified OS containment is available.

## Native Go toolchains

Trusted native foreground and background commands resolve the installed Go
binary through the effective operator-approved PATH. Managed agent commands
receive private paths for `HOME`, `GOCACHE`, `GOMODCACHE`, `GOPATH`, and other
toolchain caches; a host `GOCACHE` assignment is not restored into that
agent's private environment. These paths organize state, **not** a security
boundary: a malicious subprocess with the CodeMCP service identity can still
access other files readable by that OS user.

To populate module dependencies for an approved project, use a trusted
operator shell and the project's pinned `go.mod` and `go.sum`:

```sh
cd /path/to/approved/workspace
go mod download
go mod verify
go test ./...
```

Network downloads follow the selected Go toolchain's `GOPROXY`, `GOSUMDB`,
private-module configuration and environment. CodeMCP does not force offline
resolution in trusted host mode. For intentionally offline execution, arrange
a previously populated, independently reviewed module cache and configure
`GOPROXY=off` only after verifying that required module source archives exist.
A compiled Go build cache alone cannot replace source modules.

## Retired staging mount

The old `CM_AGENT_GO_MODCACHE_STAGING` variable is no longer read by the
CodeMCP runtime. No directory is automatically mounted read-only into
`/tmp/go/pkg/mod`, and adding this environment variable does not authorize a
sandbox or make untrusted execution available. Existing staging directories
are **not deleted or migrated** by this removal; operators may retain them as
ordinary independently audited backups.

For any future untrusted/offline agent execution, a separately verified OS
containment adapter must enforce filesystem and network denial. Host-mode
cache path isolation, environment filtering, or a prepared Go module tree
cannot substitute for that boundary.
