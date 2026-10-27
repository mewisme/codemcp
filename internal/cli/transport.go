package cli

import (
	"fmt"
	"os"
	"strings"

	"github.com/spf13/cobra"
	cftunnel "go.mewis.me/cf-tunnel"

	"go.mewis.me/codemcp/internal/cli/presentation"
	"go.mewis.me/codemcp/internal/config"
	mcpnetwork "go.mewis.me/codemcp/internal/network"
	"go.mewis.me/codemcp/internal/secretstore"
	"go.mewis.me/codemcp/internal/tunnel"
)

func runtimeCommand() *cobra.Command {
	cmd := &cobra.Command{Use: "runtime", Short: "Manage the CodeMCP runtime and installed service"}
	cmd.AddCommand(upCommand(), downCommand(), restartCommand(), statusCommand(), logsCommand(), doctorCommand())
	return cmd
}

func transportCommand() *cobra.Command {
	cmd := &cobra.Command{Use: "transport", Short: "Manage MCP transports independently", Long: "Configure the local HTTP, Cloudflare, and OpenAI Secure MCP Tunnel transports. Legacy cm http, cm auth, cm mcp, and cm tunnel commands remain supported."}
	cmd.AddCommand(transportListCommand(), transportHTTPCommand(), transportCloudflareCommand(), transportOpenAICommand())
	if endpoints := findDirectCanonicalChild(networkCommand(), "endpoints"); endpoints != nil {
		cmd.AddCommand(endpoints)
	}
	return cmd
}

type transportOverview struct {
	Name       string `json:"name"`
	Enabled    bool   `json:"enabled"`
	Configured bool   `json:"configured"`
	Endpoint   string `json:"endpoint,omitempty"`
}

func transportListCommand() *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{Use: "list", Short: "List independent MCP transports and configuration state", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
		cfg, err := config.Load()
		if err != nil {
			return err
		}
		cloudflare := cfg.Integrations.Cloudflare
		values := []transportOverview{
			{Name: "http", Enabled: cfg.HTTP.MCP.Enabled, Configured: cfg.HTTP.MCP.Port > 0},
			{Name: "cloudflare quick", Enabled: cloudflare.Quick.Enabled, Configured: cloudflare.Auth.Enabled && strings.TrimSpace(cloudflare.Auth.TokenHash) != ""},
			{Name: "cloudflare managed", Enabled: cloudflare.Managed.Enabled, Configured: cloudflare.Auth.Enabled && strings.TrimSpace(cloudflare.Auth.TokenHash) != "" && cloudflareManagedTokenConfigured()},
			{Name: "openai", Enabled: cfg.Tunnel.Enabled, Configured: tunnel.Configured(cfg.Tunnel)},
		}
		if cfg.HTTP.MCP.Enabled {
			values[0].Endpoint = endpointURL(mcpnetwork.LoopbackHost, cfg.HTTP.MCP.Port, "/mcp")
		}
		if asJSON {
			return writeResultJSON(cmd, values)
		}
		p := commandPresenter(cmd)
		p.Section("MCP transports")
		for _, value := range values {
			state := "disabled"
			if value.Enabled {
				state = "enabled"
				if !value.Configured {
					state = "not configured"
				}
			}
			p.SubsectionItem(value.Name, false)
			fields := []presentation.Field{{Label: "state", Value: state}}
			if value.Endpoint != "" {
				fields = append(fields, presentation.Field{Label: "endpoint", Value: value.Endpoint})
			}
			p.NestedFields(fields...)
		}
		return nil
	}}
	addJSONResultFlag(cmd, &asJSON)
	return cmd
}

func transportHTTPCommand() *cobra.Command {
	cmd := &cobra.Command{Use: "http", Short: "Manage the loopback MCP HTTP transport"}
	cmd.AddCommand(
		transportHTTPStatusCommand(),
		scopedToggleCommand("enable", "Enable MCP HTTP transport", "MCP HTTP transport enabled", "transports.http.mcp.enabled", true),
		scopedToggleCommand("disable", "Disable MCP HTTP transport", "MCP HTTP transport disabled", "transports.http.mcp.enabled", false),
		scopedValueCommand("port", "Set MCP HTTP listen port", "MCP HTTP port updated", "transports.http.mcp.port"),
	)
	serve := mcpHTTPCommand()
	serve.Use = "serve"
	cmd.AddCommand(serve)
	cmd.AddCommand(transportAuthCommand("mcp"))
	for _, name := range []string{"exposure", "security"} {
		if group := findDirectCanonicalChild(httpSettingsCommand(), name); group != nil {
			cmd.AddCommand(group)
		}
	}
	if endpoints := findDirectCanonicalChild(networkCommand(), "endpoints"); endpoints != nil {
		cmd.AddCommand(endpoints)
	}
	return cmd
}

func transportHTTPStatusCommand() *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{Use: "status", Short: "Show HTTP configuration and authentication state", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
		cfg, err := config.Load()
		if err != nil {
			return err
		}
		status := struct {
			Enabled        bool   `json:"enabled"`
			Port           int    `json:"port"`
			Endpoint       string `json:"endpoint,omitempty"`
			AuthEnabled    bool   `json:"auth_enabled"`
			AuthConfigured bool   `json:"auth_configured"`
		}{Enabled: cfg.HTTP.MCP.Enabled, Port: cfg.HTTP.MCP.Port, AuthEnabled: cfg.HTTP.MCP.Auth.Enabled, AuthConfigured: strings.TrimSpace(cfg.HTTP.MCP.Auth.TokenHash) != ""}
		if status.Enabled {
			status.Endpoint = endpointURL(mcpnetwork.LoopbackHost, status.Port, "/mcp")
		}
		if asJSON {
			return writeResultJSON(cmd, status)
		}
		p := commandPresenter(cmd)
		p.Section("HTTP MCP transport")
		p.Fields(presentation.Field{Label: "enabled", Value: status.Enabled}, presentation.Field{Label: "port", Value: status.Port}, presentation.Field{Label: "authentication", Value: status.AuthEnabled}, presentation.Field{Label: "credential configured", Value: status.AuthConfigured})
		if status.Endpoint != "" {
			p.Fields(presentation.Field{Label: "endpoint", Value: status.Endpoint})
		}
		return nil
	}}
	addJSONResultFlag(cmd, &asJSON)
	return cmd
}

func transportCloudflareCommand() *cobra.Command {
	cmd := &cobra.Command{Use: "cloudflare", Short: "Manage Cloudflare Quick and dashboard-managed MCP ingress"}
	cmd.AddCommand(transportCloudflareStatusCommand(), transportCloudflareQuickCommand(), transportCloudflareManagedCommand())
	cmd.AddCommand(transportAuthCommand("cloudflare"))
	if endpoints := findDirectCanonicalChild(networkCommand(), "endpoints"); endpoints != nil {
		cmd.AddCommand(endpoints)
	}
	return cmd
}

func transportCloudflareQuickCommand() *cobra.Command {
	cmd := &cobra.Command{Use: "quick", Short: "Manage ephemeral Cloudflare Quick ingress"}
	cmd.AddCommand(
		scopedToggleCommand("enable", "Enable Cloudflare Quick MCP ingress", "Cloudflare Quick ingress enabled", "transports.cloudflare.quick.enabled", true),
		scopedToggleCommand("disable", "Disable Cloudflare Quick MCP ingress", "Cloudflare Quick ingress disabled", "transports.cloudflare.quick.enabled", false),
	)
	return cmd
}

func transportCloudflareManagedCommand() *cobra.Command {
	cmd := &cobra.Command{Use: "managed", Short: "Manage dashboard-managed Cloudflare MCP ingress"}
	cmd.AddCommand(
		scopedToggleCommand("enable", "Enable dashboard-managed Cloudflare ingress", "Managed Cloudflare ingress enabled", "transports.cloudflare.managed.enabled", true),
		scopedToggleCommand("disable", "Disable dashboard-managed Cloudflare ingress", "Managed Cloudflare ingress disabled", "transports.cloudflare.managed.enabled", false),
	)
	token := &cobra.Command{Use: "token", Short: "Manage the Cloudflare dashboard connector token source"}
	token.AddCommand(scopedValueCommand("env", "Set the CM_SECRET_ environment variable for one-time connector token import", "Cloudflare token import environment updated", "transports.cloudflare.managed.token_env"))
	var fromEnv string
	set := &cobra.Command{Use: "set [connector-token]", Short: "Store the Cloudflare managed connector token", Long: "Store a Dashboard-managed connector token in SecretStore. Omit the value to enter it through protected input. The token is independent of the Cloudflare MCP bearer credential.\n\n" + protectedArgumentWarning, Args: cobra.MaximumNArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		explicit := ""
		if len(args) == 1 {
			explicit = args[0]
		}
		value, err := readProtectedInput(cmd, protectedInputOptions{Label: "Cloudflare managed connector token", Explicit: explicit, ExplicitSet: len(args) == 1, FromEnv: fromEnv})
		if err != nil {
			return err
		}
		defer zeroProtectedString(&value)
		if _, err := cftunnel.ParseToken(value); err != nil {
			return fmt.Errorf("invalid Cloudflare managed connector token format")
		}
		if err := secretstore.New(config.RootPath()).Put(config.CloudflareManagedSecretName, value); err != nil {
			return err
		}
		renderMutationSuccess(cmd, "Cloudflare managed connector token stored", presentation.Field{Label: "credential", Value: "cloudflare-managed"})
		return nil
	}}
	set.Flags().StringVar(&fromEnv, "from-env", "", "Import the connector token from a CM_SECRET_ environment variable")
	remove := &cobra.Command{Use: "remove", Short: "Remove the stored Cloudflare managed connector token", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
		cfg, err := config.Load()
		if err != nil {
			return err
		}
		if name := cfg.Integrations.Cloudflare.Managed.TokenEnv; name != "" && strings.TrimSpace(os.Getenv(name)) != "" {
			return fmt.Errorf("unset Cloudflare managed token import environment variable %s before removal to prevent automatic reimport", name)
		}
		if err := secretstore.New(config.RootPath()).Clear(config.CloudflareManagedSecretName); err != nil {
			return err
		}
		renderMutationSuccess(cmd, "Cloudflare managed connector token removed", presentation.Field{Label: "credential", Value: "cloudflare-managed"})
		return nil
	}}
	token.AddCommand(set, remove)
	cmd.AddCommand(token)
	return cmd
}

func cloudflareManagedTokenConfigured() bool {
	_, err := secretstore.New(config.RootPath()).Get(config.CloudflareManagedSecretName)
	return err == nil
}

func transportCloudflareStatusCommand() *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{Use: "status", Short: "Show Cloudflare ingress modes and authentication state", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
		cfg, err := config.Load()
		if err != nil {
			return err
		}
		state := struct {
			QuickEnabled           bool   `json:"quick_enabled"`
			ManagedEnabled         bool   `json:"managed_enabled"`
			ManagedTokenEnv        string `json:"managed_token_env,omitempty"`
			ManagedTokenConfigured bool   `json:"managed_token_configured"`
			AuthEnabled            bool   `json:"auth_enabled"`
			AuthConfigured         bool   `json:"auth_configured"`
		}{
			QuickEnabled:           cfg.Integrations.Cloudflare.Quick.Enabled,
			ManagedEnabled:         cfg.Integrations.Cloudflare.Managed.Enabled,
			ManagedTokenEnv:        cfg.Integrations.Cloudflare.Managed.TokenEnv,
			ManagedTokenConfigured: cloudflareManagedTokenConfigured(),
			AuthEnabled:            cfg.Integrations.Cloudflare.Auth.Enabled,
			AuthConfigured:         strings.TrimSpace(cfg.Integrations.Cloudflare.Auth.TokenHash) != "",
		}
		if asJSON {
			return writeResultJSON(cmd, state)
		}
		commandPresenter(cmd).Section("Cloudflare MCP ingress")
		commandPresenter(cmd).Fields(
			presentation.Field{Label: "quick", Value: state.QuickEnabled},
			presentation.Field{Label: "managed", Value: state.ManagedEnabled},
			presentation.Field{Label: "token import environment name", Value: state.ManagedTokenEnv},
			presentation.Field{Label: "managed token stored", Value: state.ManagedTokenConfigured},
			presentation.Field{Label: "MCP authentication", Value: state.AuthEnabled},
			presentation.Field{Label: "MCP credential configured", Value: state.AuthConfigured},
		)
		return nil
	}}
	addJSONResultFlag(cmd, &asJSON)
	return cmd
}

func transportOpenAICommand() *cobra.Command {
	cmd := tunnelCommand()
	cmd.Use = "openai"
	cmd.Short = "Manage the OpenAI Secure MCP Tunnel and credentials"
	return cmd
}

func transportAuthCommand(kind string) *cobra.Command {
	cmd := authKindCommand(kind)
	cmd.Use = "auth"
	cmd.Short = "Manage " + kind + " MCP authentication independently of other transports"
	if create := findDirectCanonicalChild(cmd, "create"); create != nil {
		create.Use = "rotate"
		create.Short = "Generate and rotate the " + kind + " MCP bearer credential"
	}
	return cmd
}

func groupRootCommands(root *cobra.Command) {
	groups := []struct {
		id, title string
		names     []string
	}{
		{"daily", "Everyday commands:", []string{"up", "down", "restart", "status", "logs", "doctor", "tui", "find"}},
		{"setup", "Install and configuration:", []string{"install", "upgrade", "init", "uninit", "config", "auth"}},
		{"transport", "Transports and connectivity:", []string{"transport", "mcp", "http", "tunnel", "network", "upstream", "serve"}},
		{"operate", "Workspace and operations:", []string{"runtime", "service", "workspace", "request", "tools", "execution", "process", "activity", "agent", "skills", "prompt"}},
		{"integrate", "Integrations and administration:", []string{"integration", "telegram", "llm", "notification", "telemetry", "permissions", "shell", "health", "completion", "version"}},
	}
	for _, group := range groups {
		root.AddGroup(&cobra.Group{ID: group.id, Title: group.title})
		for _, name := range group.names {
			if command := findDirectCanonicalChild(root, name); command != nil {
				command.GroupID = group.id
			}
		}
	}
	for _, command := range root.Commands() {
		if command.Hidden || command.GroupID != "" {
			continue
		}
		panic(fmt.Sprintf("root CLI command %q is missing a help group", command.Name()))
	}
}
