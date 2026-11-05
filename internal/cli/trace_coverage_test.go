package cli

import (
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"

	"github.com/spf13/cobra"
)

type commandTraceClass string

const (
	commandTraceTrivial      commandTraceClass = "trivial"
	commandTraceInstrumented commandTraceClass = "instrumented"
	commandTraceStreaming    commandTraceClass = "streaming"
)

type commandTraceContract struct {
	Class    commandTraceClass
	Expected []string
}

func commandTraceContracts() map[string]commandTraceContract {
	contracts := map[string]commandTraceContract{}
	add := func(class commandTraceClass, expected []string, paths ...string) {
		for _, path := range paths {
			contracts[path] = commandTraceContract{Class: class, Expected: append([]string(nil), expected...)}
		}
	}
	add(commandTraceTrivial, nil, "config", "doctor", "health", "network interfaces", "network endpoints", "notification status", "tunnel config", "activity view", "logs path", "version")
	add(commandTraceTrivial, nil, "_desktop inspect", "_desktop bootstrap", "_desktop setup inspect", "_desktop setup execute", "_desktop setup verify")
	add(commandTraceTrivial, nil,
		"tools list",
		"execution list", "execution view", "process list", "process view", "process clear", "workspace context", "workspace container membership list",
		"agent spawn", "agent list", "agent get", "agent reasoning", "agent send", "agent wait", "agent cancel",
	)
	add(commandTraceTrivial, nil, "prompt list", "prompt get", "prompt run", "prompt create", "prompt update", "prompt delete")
	add(commandTraceTrivial, nil, "skills list", "skills info")
	add(commandTraceTrivial, nil, "service list", "service restart", "service reconnect", "service status")
	add(commandTraceInstrumented, []string{"skills.add.repository.acquire.completed", "skills.add.security.review.completed", "skills.add.install.completed"}, "skills add")
	add(commandTraceInstrumented, []string{"skills.update.acquire.completed", "skills.update.security.review.completed", "skills.update.install.completed"}, "skills update")
	add(commandTraceInstrumented, []string{"skills.remove.completed"}, "skills remove")
	add(commandTraceStreaming, []string{"logs.snapshot.load.completed"}, "logs")
	add(commandTraceStreaming, []string{"runtime.events.connect.completed", "logs.snapshot.load.completed"}, "logs follow")
	add(commandTraceStreaming, nil, "tui", "activity stream", "execution feed", "execution stream", "request stream", "agent completion feed")
	add(commandTraceStreaming, nil, "mcp stdio")
	add(commandTraceStreaming, nil, "mcp http")
	add(commandTraceInstrumented, []string{"server.config.load.completed", "runtime.session.completed"}, "serve", "_service run")
	add(commandTraceInstrumented, []string{"service.backend.start.completed", "service.runtime.ready.wait.completed"}, "up")
	add(commandTraceInstrumented, []string{"service.backend.stop.completed"}, "down")
	add(commandTraceInstrumented, []string{"service.backend.stop.completed", "service.backend.start.completed"}, "restart")
	add(commandTraceInstrumented, []string{"service.backend.start.completed", "service.runtime.ready.wait.completed"}, "_desktop up")
	add(commandTraceInstrumented, []string{"service.backend.stop.completed"}, "_desktop down")
	add(commandTraceInstrumented, []string{"service.backend.stop.completed", "service.backend.start.completed"}, "_desktop restart")
	add(commandTraceInstrumented, []string{"config.initialize.completed", "config.persist.completed"}, "init")
	add(commandTraceInstrumented, []string{"config.uninitialize.completed", "config.root.remove.completed"}, "uninit")
	add(commandTraceInstrumented, []string{"install.apply.completed"}, "install")
	add(commandTraceTrivial, nil, "_service uninstall")
	add(commandTraceTrivial, nil, "_service postinstall")
	add(commandTraceInstrumented, []string{"auth.token.rotate.completed"}, "auth mcp create", "auth cloudflare create")
	add(commandTraceInstrumented, []string{"auth.state.set.completed"}, "auth mcp disable", "auth mcp enable")
	add(commandTraceInstrumented, []string{"auth.status.completed"}, "auth status", "auth mcp status", "auth cloudflare status")
	add(commandTraceInstrumented, []string{"completion.script.generate.completed", "completion.generate.completed"}, "completion")
	add(commandTraceInstrumented, []string{"config.source.inspect.completed"}, "config path")
	add(commandTraceInstrumented, []string{"setting.read.completed"}, "config get", "config list", "config diff", "config snapshot")
	add(commandTraceInstrumented, []string{"setting.set.completed"}, "config patch")
	add(commandTraceInstrumented, []string{"config.why.lookup.completed", "config.why.render.completed"}, "config why")
	add(commandTraceInstrumented, []string{"setting.set.completed"}, "config set")
	add(commandTraceInstrumented, []string{"setting.set.completed"}, "auth cloudflare enable", "auth cloudflare disable")
	add(commandTraceInstrumented, []string{"setting.set.completed"},
		"agent config backend", "agent config parallel",
		"http mcp enable", "http mcp disable", "http mcp port", "http exposure mode", "http exposure interface add", "http exposure interface remove",
		"http security insecure allow", "http security insecure deny", "http security loopback auth allow", "http security loopback auth require",
		"auth mcp legacy bearer enable", "auth mcp legacy bearer disable",
		"permissions allow dir add", "permissions allow dir remove",
		"shell path",
		"notification approval enable", "notification approval disable",
		"notification approval pending enable", "notification approval pending disable",
		"notification approval resolved enable", "notification approval resolved disable",
		"notification shell enable", "notification shell disable",
		"notification telegram enable", "notification telegram disable",
		"notification completion enable", "notification completion disable",
		"notification completion shell enable", "notification completion shell disable",
		"notification completion telegram enable", "notification completion telegram disable",
		"integration ponytail enable", "integration ponytail disable", "integration ponytail mode",
		"integration caveman enable", "integration caveman disable", "integration caveman mode",
		"integration fanout enable", "integration fanout disable", "integration fanout mode",
		"integration rtk enable", "integration rtk disable", "integration rtk path",
		"integration codegraph enable", "integration codegraph disable", "integration codegraph path",
		"integration typesafe enable", "integration typesafe disable", "integration typesafe model", "integration typesafe timeout", "integration typesafe key set",
		"telegram token set",
		"tunnel admin organization set", "tunnel admin workspace set", "tunnel admin tenant set",
		"tunnel admin enable", "tunnel admin disable", "tunnel key set",
	)
	add(commandTraceInstrumented, []string{"setting.unset.completed"}, "config unset", "tunnel key remove", "tunnel admin key remove", "integration typesafe key remove", "telegram token remove")
	add(commandTraceInstrumented, []string{"setting.read.completed"}, "telegram token status", "telegram setup")
	add(commandTraceInstrumented, []string{"telegram.authorization.set.completed"}, "telegram logout")
	add(commandTraceTrivial, nil, "integration typesafe status", "integration typesafe doctor", "integration typesafe probe")
	add(commandTraceTrivial, nil,
		"integration browser status", "integration browser doctor",
		"integration chatgpt-web status", "integration chatgpt-web logout", "integration chatgpt-web doctor",
	)
	add(commandTraceInstrumented, []string{"chatgpt.auth.verification.poll.completed"}, "integration chatgpt-web login")
	add(commandTraceTrivial, nil, "integration rtk status")
	add(commandTraceInstrumented, []string{"integration.rtk.probe.completed"}, "integration rtk probe")
	add(commandTraceInstrumented, []string{"integration.rtk.install.completed"}, "integration rtk install", "integration rtk install global")
	add(commandTraceTrivial, nil, "integration codegraph status", "integration codegraph init", "integration codegraph sync", "integration codegraph workspace status")
	add(commandTraceInstrumented, []string{"integration.codegraph.probe.completed"}, "integration codegraph probe")
	add(commandTraceInstrumented, []string{"integration.codegraph.install.completed"}, "integration codegraph install", "integration codegraph install global")
	add(commandTraceTrivial, nil, "integration cf status", "integration cf update", "integration cf remove")
	add(commandTraceInstrumented, []string{"integration.cf.probe.completed"}, "integration cf probe")
	add(commandTraceInstrumented, []string{"integration.cf.install.completed"}, "integration cf install")
	add(commandTraceTrivial, nil, "telemetry status", "telemetry show")
	add(commandTraceInstrumented, []string{"setting.set.completed"}, "telemetry enable", "telemetry disable")
	add(commandTraceInstrumented, []string{"setting.rotate.completed"}, "config rotate")
	add(commandTraceInstrumented, []string{"setting.reveal.completed"}, "config reveal")
	add(commandTraceInstrumented, []string{"config.secrets.migrate.completed"}, "config migrate")
	add(commandTraceInstrumented, []string{"config.secrets.envelope.migrate.completed"}, "config migrate secrets")
	add(commandTraceInstrumented, []string{"config.verify.completed"}, "config verify")
	add(commandTraceTrivial, nil, "config sqlite status", "config sqlite verify")
	add(commandTraceInstrumented, []string{"config.sqlite.stage.completed"}, "config sqlite stage")
	add(commandTraceInstrumented, []string{"config.sqlite.activate.completed"}, "config sqlite activate")
	add(commandTraceInstrumented, []string{"config.sqlite.snapshot.completed"}, "config sqlite snapshot")
	add(commandTraceInstrumented, []string{"logs.clear.completed"}, "logs clear")
	add(commandTraceInstrumented, []string{"upstream.store.load.completed"}, "upstream server list", "upstream server show")
	add(commandTraceInstrumented, []string{"upstream.server.save.completed"}, "upstream server add", "upstream server configure", "upstream server disable", "upstream server enable")
	add(commandTraceInstrumented, []string{"upstream.server.remove.completed"}, "upstream server remove")
	add(commandTraceInstrumented, []string{"upstream.status.list.completed"}, "upstream server status")
	add(commandTraceInstrumented, []string{"upstream.tools.discover.completed", "upstream.tools.list.completed"}, "upstream server tools")
	add(commandTraceInstrumented, []string{"oauth.login.completed"}, "upstream server auth login")
	add(commandTraceTrivial, nil, "upstream server auth complete")
	add(commandTraceInstrumented, []string{"oauth.store.delete.completed"}, "upstream server auth logout")
	add(commandTraceInstrumented, []string{"oauth.store.status.completed"}, "upstream server auth status")
	add(commandTraceInstrumented, []string{"request.list.completed"}, "request list")
	add(commandTraceInstrumented, []string{"request.view.completed"}, "request view")
	add(commandTraceInstrumented, []string{"request.resolve.completed"}, "request approve", "request deny")
	add(commandTraceInstrumented, []string{"request.grants.completed"}, "request grant list")
	add(commandTraceInstrumented, []string{"request.revoke-grant.completed"}, "request grant revoke")
	add(commandTraceInstrumented, []string{"request.explain.completed"}, "request explain", "request explain retry")
	add(commandTraceInstrumented, []string{"request.explain.status.completed"}, "request explain status")
	add(commandTraceTrivial, nil, "request explain view")
	add(commandTraceInstrumented, []string{"setting.set.completed"}, "request explain mode")
	add(commandTraceTrivial, nil,
		"llm status", "llm use", "llm models", "llm probe",
		"llm provider list", "llm provider show", "llm provider add", "llm provider configure", "llm provider remove",
		"llm provider key set", "llm provider key clear",
		"llm ollama status", "llm ollama use", "llm ollama models", "llm ollama model", "llm ollama key set", "llm ollama key clear",
		"llm ollama status", "llm ollama use", "llm ollama models", "llm ollama mode", "llm ollama model", "llm ollama key set", "llm ollama key clear",
	)
	add(commandTraceInstrumented, []string{"completion.current.completed"}, "agent completion current")
	add(commandTraceInstrumented, []string{"completion.doctor.completed"}, "agent completion doctor")
	add(commandTraceInstrumented, []string{"completion.list.completed"}, "agent completion list")
	add(commandTraceInstrumented, []string{"completion.view.completed"}, "agent completion view")
	add(commandTraceInstrumented, []string{"status.snapshot.completed"}, "status")
	add(commandTraceInstrumented, []string{"setting.set.completed"}, "tunnel admin key set")
	add(commandTraceInstrumented, []string{"tunnel.admin-key.status.completed"}, "tunnel admin key status")
	add(commandTraceInstrumented, []string{"setting.verify.completed"}, "tunnel admin key verify", "tunnel admin verify")
	add(commandTraceInstrumented, []string{"tunnel.admin.list.completed"}, "tunnel list")
	add(commandTraceInstrumented, []string{"tunnel.admin.get.completed"}, "tunnel get")
	add(commandTraceInstrumented, []string{"tunnel.managed.use.completed"}, "tunnel use")
	add(commandTraceInstrumented, []string{"tunnel.admin.create.completed"}, "tunnel create")
	add(commandTraceInstrumented, []string{"tunnel.admin.update.completed"}, "tunnel update")
	add(commandTraceInstrumented, []string{"tunnel.admin.delete.completed"}, "tunnel delete")
	add(commandTraceInstrumented, []string{"tunnel.runtime.configure.completed"}, "tunnel configure", "tunnel disable", "tunnel enable")
	add(commandTraceInstrumented, []string{"status.tunnel.fetch.completed"}, "tunnel status")
	add(commandTraceInstrumented, []string{"tunnel.metadata.fetch.completed"}, "tunnel sync")
	add(commandTraceInstrumented, []string{"tunnel.metadata.fetch.completed"}, "tunnel run")
	add(commandTraceInstrumented, []string{"update.apply.completed"}, "upgrade")
	add(commandTraceInstrumented, []string{"update.release.resolve.completed"}, "upgrade check")
	add(commandTraceInstrumented, []string{"workspace.register.completed", "workspace.registry.persist.completed"}, "workspace register")
	add(commandTraceInstrumented, []string{"workspace.relocate.completed", "workspace.registry.persist.completed"}, "workspace relocate")
	add(commandTraceInstrumented, []string{"workspace.unregister.completed"}, "workspace clean")
	add(commandTraceInstrumented, []string{"workspace.unregister.completed", "workspace.registry.persist.completed"}, "workspace unregister")
	add(commandTraceInstrumented, []string{"workspace.delete-state.completed"}, "workspace purge")
	add(commandTraceInstrumented, []string{"workspace.registry.load.completed"}, "workspace list", "workspace show", "workspace doctor", "workspace access list", "workspace container list", "workspace container show")
	add(commandTraceInstrumented, []string{"workspace.allow-dir.add.completed"}, "workspace access add")
	add(commandTraceInstrumented, []string{"workspace.allow-dir.remove.completed"}, "workspace access remove")
	add(commandTraceInstrumented, []string{"workspace.container.create.completed"}, "workspace container create")
	add(commandTraceInstrumented, []string{"workspace.container.rename.completed"}, "workspace container rename")
	add(commandTraceInstrumented, []string{"workspace.container.delete.completed"}, "workspace container delete")
	add(commandTraceInstrumented, []string{"workspace.container.membership.completed"}, "workspace container add", "workspace container remove")
	add(commandTraceTrivial, nil, "find", "transport list", "transport http status", "transport cloudflare status", "transport endpoints", "transport http endpoints", "transport cloudflare endpoints")
	add(commandTraceTrivial, nil, "transport cloudflare managed token set", "transport cloudflare managed token remove")
	add(commandTraceInstrumented, []string{"setting.set.completed"},
		"transport cloudflare quick enable", "transport cloudflare quick disable", "transport cloudflare managed enable", "transport cloudflare managed disable", "transport cloudflare managed token env",
		"transport http enable", "transport http disable", "transport http port",
	)
	for _, pair := range [][2]string{
		{"runtime doctor", "doctor"}, {"runtime down", "down"}, {"runtime logs", "logs"},
		{"runtime logs clear", "logs clear"}, {"runtime logs follow", "logs follow"}, {"runtime logs path", "logs path"},
		{"runtime restart", "restart"}, {"runtime status", "status"}, {"runtime up", "up"},
		{"transport http auth rotate", "auth mcp create"}, {"transport http auth enable", "auth mcp enable"},
		{"transport http auth disable", "auth mcp disable"}, {"transport http auth status", "auth mcp status"},
		{"transport http auth legacy bearer enable", "auth mcp legacy bearer enable"},
		{"transport http auth legacy bearer disable", "auth mcp legacy bearer disable"},
		{"transport cloudflare auth rotate", "auth cloudflare create"},
		{"transport cloudflare auth enable", "auth cloudflare enable"},
		{"transport cloudflare auth disable", "auth cloudflare disable"},
		{"transport cloudflare auth status", "auth cloudflare status"},
		{"transport http serve", "mcp http"},
	} {
		contracts[pair[0]] = contracts[pair[1]]
	}
	for path, contract := range contracts {
		switch {
		case strings.HasPrefix(path, "tunnel "):
			contracts["transport openai "+strings.TrimPrefix(path, "tunnel ")] = contract
		case strings.HasPrefix(path, "http exposure "), strings.HasPrefix(path, "http security "):
			contracts["transport "+path] = contract
		}
	}
	return contracts
}

func TestExecutableCommandsHaveTraceClassification(t *testing.T) {
	root := newRootCommand()
	actual := executableCommandPaths(root)
	contracts := commandTraceContracts()
	for _, path := range actual {
		contract, ok := contracts[path]
		if !ok {
			t.Errorf("executable command %q has no trace classification", path)
			continue
		}
		switch contract.Class {
		case commandTraceTrivial, commandTraceInstrumented, commandTraceStreaming:
		default:
			t.Errorf("executable command %q has invalid trace class %q", path, contract.Class)
		}
		if contract.Class == commandTraceInstrumented && len(contract.Expected) == 0 {
			t.Errorf("instrumented command %q has no expected trace sequence", path)
		}
	}
	actualSet := map[string]bool{}
	for _, path := range actual {
		actualSet[path] = true
	}
	for path := range contracts {
		if !actualSet[path] {
			t.Errorf("stale trace classification for non-executable command %q", path)
		}
	}
}

func TestInstrumentedCommandsDefineStableTraceSequence(t *testing.T) {
	for path, contract := range commandTraceContracts() {
		if contract.Class != commandTraceInstrumented {
			continue
		}
		seen := map[string]bool{}
		for _, name := range contract.Expected {
			if strings.TrimSpace(name) == "" || strings.ContainsAny(name, "*?[]") {
				t.Errorf("instrumented command %q has unstable trace event %q", path, name)
			}
			if seen[name] {
				t.Errorf("instrumented command %q repeats trace event %q", path, name)
			}
			seen[name] = true
		}
	}
}

func TestTraceContractsReferenceDeclaredEvents(t *testing.T) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot resolve trace coverage test source path")
	}
	internalRoot := filepath.Dir(filepath.Dir(file))
	var source strings.Builder
	err := filepath.WalkDir(internalRoot, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".go") || strings.HasSuffix(entry.Name(), "_test.go") {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		source.Write(data)
		source.WriteByte('\n')
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	text := source.String()
	for path, contract := range commandTraceContracts() {
		for _, event := range contract.Expected {
			base := traceContractBaseName(event)
			needle := `"` + base + `"`
			if strings.HasPrefix(base, "service.backend.") {
				needle = `"service.backend."`
			}
			if !strings.Contains(text, needle) {
				t.Errorf("trace contract for %q references undeclared event %q", path, event)
			}
		}
	}
}

func traceContractBaseName(name string) string {
	for _, suffix := range []string{".completed", ".failed", ".started"} {
		if strings.HasSuffix(name, suffix) {
			return strings.TrimSuffix(name, suffix)
		}
	}
	return name
}

func executableCommandPaths(root *cobra.Command) []string {
	paths := []string{}
	var walk func(*cobra.Command)
	walk = func(cmd *cobra.Command) {
		if cmd.Run != nil || cmd.RunE != nil {
			path := strings.TrimSpace(strings.TrimPrefix(cmd.CommandPath(), root.Name()))
			if cmd == root {
				path = "<root>"
			}
			paths = append(paths, path)
		}
		for _, child := range cmd.Commands() {
			if child.Name() == "help" {
				continue
			}
			walk(child)
		}
	}
	walk(root)
	sort.Strings(paths)
	return paths
}
