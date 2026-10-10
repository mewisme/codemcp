package cli

import "github.com/spf13/cobra"

func notificationSettingsCommand() *cobra.Command {
	cmd := &cobra.Command{Use: "notification", Short: "Manage notification delivery policy"}
	cmd.AddCommand(
		notificationStatusCommand(),
		notificationApprovalCommand(),
		notificationCompletionCommand(),
		notificationProviderCommand("shell", "notifications.approval.shell"),
		notificationProviderCommand("telegram", "notifications.approval.telegram"),
	)
	return cmd
}

func notificationCompletionCommand() *cobra.Command {
	cmd := &cobra.Command{Use: "completion", Short: "Manage accepted agent completion notification policy"}
	cmd.AddCommand(
		scopedToggleCommand("enable", "Enable completion notifications", "Completion notifications enabled", "notifications.completion.enabled", true),
		scopedToggleCommand("disable", "Disable completion notifications", "Completion notifications disabled", "notifications.completion.enabled", false),
		notificationCompletionProviderCommand("shell", "notifications.completion.shell"),
		notificationCompletionProviderCommand("telegram", "notifications.completion.telegram"),
	)
	return cmd
}

func notificationCompletionProviderCommand(name, key string) *cobra.Command {
	cmd := &cobra.Command{Use: name, Short: "Manage " + name + " completion notification delivery"}
	cmd.AddCommand(
		scopedToggleCommand("enable", "Enable "+name+" completion notifications", name+" completion notifications enabled", key, true),
		scopedToggleCommand("disable", "Disable "+name+" completion notifications", name+" completion notifications disabled", key, false),
	)
	return cmd
}

func notificationApprovalCommand() *cobra.Command {
	cmd := &cobra.Command{Use: "approval", Short: "Manage approval notification policy"}
	cmd.AddCommand(
		scopedToggleCommand("enable", "Enable approval notifications", "Approval notifications enabled", "notifications.approval.enabled", true),
		scopedToggleCommand("disable", "Disable approval notifications", "Approval notifications disabled", "notifications.approval.enabled", false),
		notificationApprovalEventCommand("pending", "notifications.approval.pending"),
		notificationApprovalEventCommand("resolved", "notifications.approval.resolved"),
	)
	return cmd
}

func notificationApprovalEventCommand(name, key string) *cobra.Command {
	cmd := &cobra.Command{Use: name, Short: "Manage " + name + " approval notification delivery"}
	cmd.AddCommand(
		scopedToggleCommand("enable", "Enable "+name+" approval notifications", name+" approval notifications enabled", key, true),
		scopedToggleCommand("disable", "Disable "+name+" approval notifications", name+" approval notifications disabled", key, false),
	)
	return cmd
}

func notificationProviderCommand(name, key string) *cobra.Command {
	cmd := &cobra.Command{Use: name, Short: "Manage " + name + " approval notification delivery"}
	cmd.AddCommand(
		scopedToggleCommand("enable", "Enable "+name+" approval notifications", name+" approval notifications enabled", key, true),
		scopedToggleCommand("disable", "Disable "+name+" approval notifications", name+" approval notifications disabled", key, false),
	)
	return cmd
}
