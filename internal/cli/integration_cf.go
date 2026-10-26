package cli

import (
	"errors"

	"github.com/spf13/cobra"
	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/cli/presentation"
	"go.mewis.me/codemcp/internal/integrations/cftunnel"
)

func cfTunnelCommand() *cobra.Command {
	cmd := &cobra.Command{Use: "cf", Short: "Inspect the linked Cloudflare tunnel Go library", Long: "Inspect the in-process cf-tunnel library used by Telegram. Library updates are delivered with CodeMCP builds."}
	cmd.AddCommand(tunnelCFStatusCommand(), tunnelCFProbeCommand())
	for _, name := range []string{"install", "update", "remove"} {
		legacy := &cobra.Command{Use: name, Short: "Unavailable for linked Go library", Args: cobra.NoArgs, RunE: func(*cobra.Command, []string) error {
			return errors.New("cf-tunnel is linked into CodeMCP; update CodeMCP to change its version")
		}}
		if name == "remove" {
			legacy.Flags().Bool("yes", false, "Confirm removal (unavailable for linked libraries)")
		}
		cmd.AddCommand(legacy)
	}
	return cmd
}
func tunnelCFStatusCommand() *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{Use: "status", Short: "Show linked cf-tunnel module status", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
		status, err := application.NewCFTunnelService().Status(cmd.Context())
		if err != nil {
			return err
		}
		if asJSON {
			return writeResultJSON(cmd, status)
		}
		renderCFTunnelStatus(commandPresenter(cmd), status, "")
		return nil
	}}
	addJSONResultFlag(cmd, &asJSON)
	return cmd
}
func tunnelCFProbeCommand() *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{Use: "probe", Short: "Probe the linked cf-tunnel module", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, _ []string) error {
		result, err := application.NewCFTunnelService().Probe(cmd.Context())
		if err != nil {
			return err
		}
		if asJSON {
			return writeResultJSON(cmd, result)
		}
		renderCFTunnelStatus(commandPresenter(cmd), result.Status, result.Version)
		return nil
	}}
	addJSONResultFlag(cmd, &asJSON)
	return cmd
}
func renderCFTunnelStatus(presenter *presentation.Presenter, status cftunnel.Status, version string) {
	state := "unavailable"
	kind := presentation.StatusInactive
	if status.Verified && status.Source == cftunnel.SourceLinked {
		state, kind = "ready", presentation.StatusSuccess
	}
	presenter.StateSection(kind, "cf-tunnel is "+state)
	fields := []presentation.Field{
		{Label: "source", Value: status.Source},
		{Label: "linked version", Value: status.Version},
		{Label: "platform", Value: status.Platform},
		{Label: "verified", Value: status.Verified},
		{Label: "consumer", Value: status.Consumer},
	}
	if version != "" {
		fields = append(fields, presentation.Field{Label: "reported version", Value: version})
	}
	presenter.Fields(fields...)
}
