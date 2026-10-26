package cli

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/cli/presentation"
	"go.mewis.me/codemcp/internal/diagnostic"
	"go.mewis.me/codemcp/internal/logger"
	mcpoauth "go.mewis.me/codemcp/internal/oauth"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

func upstreamServerAuthCommand() *cobra.Command {
	command := &cobra.Command{Use: "auth", Short: "Manage OAuth authorization for an Upstream server"}
	command.AddCommand(upstreamServerAuthLoginCommand(), upstreamServerAuthCompleteCommand(), upstreamServerAuthStatusCommand(), upstreamServerAuthLogoutCommand())
	return command
}

// Completion runs in the same process as BeginManual: pending OAuth sessions
// are intentionally kept only in Go memory and never persisted across runs.
func upstreamServerAuthCompleteCommand() *cobra.Command {
	var redirectURI, issuer, clientID, clientSecretEnv, clientMetadataURL, extraScope string
	var noOpen bool
	var timeout time.Duration
	command := &cobra.Command{
		Use:               "complete <id>",
		Short:             "Authorize an Upstream using a pasted OAuth callback URL",
		Long:              "Start OAuth and enter the complete browser callback URL through protected input. Do not provide authorization codes as command arguments. For pre-registered clients, --redirect-uri must match the provider's registered URI. An unserved loopback redirect may display a browser connection error; copy the address-bar URL if supported.",
		Args:              cobra.ExactArgs(1),
		ValidArgsFunction: completeUpstreamID,
		RunE: func(cmd *cobra.Command, args []string) error {
			manager, err := loadUpstreamManagerForCommand(cmd)
			if err != nil {
				return err
			}
			server, ok := manager.Get(args[0])
			if !ok {
				return &upstreamServerNotFoundError{ServerID: args[0]}
			}
			ctx, cancel := context.WithTimeout(cmd.Context(), timeout)
			defer cancel()
			store := oauthStoreForCommand(cmd)
			flows := mcpoauth.NewFlowManager(store)
			services := application.RemoteOperatorServices{OAuth: store, OAuthFlows: flows, Upstream: manager.service.Manager()}
			dispatcher := application.NewDispatcher()
			if err := application.BindRemoteOperatorOperations(dispatcher, services); err != nil {
				return err
			}
			ctx = application.WithOperationInterface(ctx, application.OperationInterfaceCLI)
			started, err := dispatcher.Dispatch(ctx, application.DispatchRequest{
				Operation: capability.UpstreamAuthLogin,
				Input: application.UpstreamOAuthInput{
					ID: server.ID, RedirectURI: redirectURI, Issuer: issuer, ClientID: clientID,
					ClientSecretEnvVar: clientSecretEnv, ClientMetadataURL: clientMetadataURL, Scope: extraScope,
				},
			})
			if err != nil {
				return err
			}
			session, ok := started.Value.(mcpoauth.FlowSession)
			if !ok {
				return fmt.Errorf("OAuth login returned an invalid session")
			}
			defer flows.Cancel(session.ID)
			commandProgressSession(cmd).Append(func(p *presentation.Presenter) {
				p.ChildStatus(presentation.StatusInfo, "Authorization required")
				p.Fields(presentation.Field{Label: "url", Value: session.AuthorizationURL})
			})
			if !noOpen {
				if err := application.OpenBrowser(session.AuthorizationURL); err != nil {
					commandProgressSession(cmd).Append(func(p *presentation.Presenter) {
						p.ChildStatus(presentation.StatusWarning, "Could not open browser; use the URL above")
					})
				}
			}
			callbackURL, err := readProtectedInput(cmd, protectedInputOptions{
				Label: "Callback URL", MaxBytes: maxProtectedInputBytes,
			})
			defer zeroProtectedString(&callbackURL)
			if err != nil {
				return err
			}
			completed, err := dispatcher.Dispatch(ctx, application.DispatchRequest{
				Operation: capability.UpstreamAuthComplete,
				Input: application.UpstreamOAuthCompleteInput{
					ID: server.ID, SessionID: session.ID, CallbackURL: callbackURL,
				},
			})
			if err != nil {
				return err
			}
			status, ok := completed.Value.(mcpoauth.Status)
			if !ok || !status.Configured {
				return fmt.Errorf("OAuth completion returned no credential status")
			}
			// Completion persists credentials and disconnects the old upstream.
			// A separate health probe is advisory; authorization is already
			// stored even when the remote server cannot reconnect immediately.
			healthCtx, cancelHealth := context.WithTimeout(ctx, 8*time.Second)
			health := manager.CheckHealth(healthCtx, server.ID, true)
			cancelHealth()
			renderEntityMutationSuccess(cmd, "Authorization stored", server.ID,
				presentation.Field{Label: "issuer", Value: status.Issuer},
				presentation.Field{Label: "registration", Value: status.Registration},
				presentation.Field{Label: "health", Value: health.Health})
			if health.Health != "connected" {
				commandProgressSession(cmd).Append(func(p *presentation.Presenter) {
					p.ChildStatus(presentation.StatusWarning, "Authorization stored, but the Upstream connection is not ready")
				})
			}
			return nil
		},
	}
	command.Flags().StringVar(&redirectURI, "redirect-uri", "", "exact provider-approved HTTP(S) callback URI (default: unserved loopback URL)")
	command.Flags().StringVar(&issuer, "issuer", "", "authorization server issuer")
	command.Flags().StringVar(&clientID, "client-id", "", "pre-registered OAuth client ID")
	command.Flags().StringVar(&clientSecretEnv, "client-secret-env", "", "environment variable containing the OAuth client secret")
	command.Flags().StringVar(&clientMetadataURL, "client-metadata-url", "", "Client ID Metadata Document URL")
	command.Flags().StringVar(&extraScope, "scope", "", "additional OAuth scopes")
	command.Flags().BoolVar(&noOpen, "no-open", false, "print the authorization URL without opening a browser")
	command.Flags().DurationVar(&timeout, "timeout", 10*time.Minute, "OAuth login timeout")
	return command
}

func upstreamServerAuthLoginCommand() *cobra.Command {
	var issuer, clientID, clientSecretEnv, clientMetadataURL, extraScope string
	var noOpen bool
	var timeout time.Duration
	command := &cobra.Command{
		Use:               "login <id>",
		Short:             "Authorize an HTTP Upstream with OAuth",
		Long:              "Authorize an HTTP Upstream using an ephemeral loopback listener. If your browser cannot reach the listener or the provider rejects dynamic localhost callbacks, use 'cm upstream server auth complete <id>' for the protected manual callback flow with an optional --redirect-uri registered at the provider. A callback from an earlier login cannot be reused for a new flow.",
		Args:              cobra.ExactArgs(1),
		ValidArgsFunction: completeUpstreamID,
		RunE: func(cmd *cobra.Command, args []string) error {
			manager, err := loadUpstreamManagerForCommand(cmd)
			if err != nil {
				return err
			}
			server, ok := manager.Get(args[0])
			if !ok {
				return &upstreamServerNotFoundError{ServerID: args[0]}
			}
			if server.Transport != "http" {
				return fmt.Errorf("OAuth login requires an HTTP upstream server")
			}
			if server.Auth.Type == "none" {
				return &diagnostic.Error{
					Title: "Upstream OAuth is disabled", Summary: "OAuth is disabled for " + server.ID + ".",
					Details: []string{"OAuth login requires an HTTP Upstream with OAuth or automatic authentication enabled.", "Enable OAuth for this Upstream before retrying login."},
					Actions: []diagnostic.Action{
						{Title: "Enable OAuth", Command: fmt.Sprintf("cm upstream server configure '%s' --auth oauth", strings.ReplaceAll(server.ID, "'", "'\\''"))},
						{Title: "Retry authorization", Command: fmt.Sprintf("cm upstream server auth login '%s'", strings.ReplaceAll(server.ID, "'", "'\\''"))},
					},
				}
			}
			ctx, cancel := context.WithTimeout(cmd.Context(), timeout)
			defer cancel()
			logCommandVerbose(cmd, "OAUTH", "oauth.authorization.preparing", "Preparing upstream OAuth authorization", logger.WithVerbose("server", server.ID))
			store := oauthStoreForCommand(cmd)
			log := commandLogger(cmd)
			progress := newCommandProgress(cmd, "OAUTH")
			progress.Start("oauth.starting", "Starting OAuth authorization", "OAuth authorization started")
			credential, err := store.Login(ctx, mcpoauth.LoginConfig{
				ServerID: server.ID, ServerURL: server.URL, Scope: server.Auth.Scope, Issuer: issuer,
				ClientID: clientID, ClientSecretEnvVar: clientSecretEnv, ClientMetadataURL: clientMetadataURL,
			}, mcpoauth.LoginOptions{ExtraScope: extraScope, OnURL: func(raw string) error {
				commandProgressSession(cmd).Append(func(p *presentation.Presenter) {
					p.ChildStatus(presentation.StatusInfo, "Authorization required")
					p.Fields(presentation.Field{Label: "url", Value: raw})
				})
				browserSpan := tracepkg.Start(ctx, "OAUTH", "oauth.browser.open", "Opening OAuth authorization in browser", tracepkg.Bool("skipped", noOpen))
				if noOpen {
					browserSpan.EndMessage("OAuth browser open skipped", tracepkg.Bool("skipped", true))
				} else if err := application.OpenBrowser(raw); err != nil {
					browserSpan.FailMessage("OAuth browser open failed", fmt.Errorf("browser open failed"), tracepkg.Bool("skipped", false))
					log.Verbose("OAUTH", "oauth.browser.open-failed", "Could not open OAuth browser", logger.WithVerbose("error", err.Error()))
					commandProgressSession(cmd).Append(func(p *presentation.Presenter) {
						p.ChildStatus(presentation.StatusWarning, "Could not open browser; use the URL above")
						p.Fields(presentation.Field{Label: "reason", Value: err.Error()})
					})
				} else {
					browserSpan.EndMessage("OAuth authorization opened in browser", tracepkg.Bool("skipped", false))
				}
				progress.Start("oauth.waiting", "Waiting for OAuth authorization", "OAuth authorization completed")
				return nil
			}})
			if err != nil {
				progress.Stop()
				return err
			}
			progress.Complete()
			progress = newCommandProgress(cmd, "UPSTREAM")
			progress.Start("upstream.health.checking", "Checking Upstream health", "Checked Upstream health")
			healthSpan := tracepkg.Start(ctx, "OAUTH", "oauth.post-login.health", "Checking Upstream health after OAuth login", tracepkg.String("server", server.ID))
			status := manager.CheckHealth(ctx, server.ID, true)
			if status.Health != "connected" {
				healthSpan.FailMessage("Post-login Upstream health check failed", fmt.Errorf("upstream health check did not connect"), tracepkg.String("health", string(status.Health)))
				log.Verbose("UPSTREAM", "oauth.post-login.health-warning", "OAuth completed but Upstream health check did not connect", logger.WithVerbose("error", status.LastError))
				commandProgressSession(cmd).Append(func(p *presentation.Presenter) {
					p.ChildStatus(presentation.StatusWarning, "OAuth completed but Upstream health check did not connect")
					if strings.TrimSpace(status.LastError) != "" {
						p.Fields(presentation.Field{Label: "reason", Value: status.LastError})
					}
				})
			} else {
				healthSpan.EndMessage("Post-login Upstream health check connected", tracepkg.String("health", string(status.Health)), tracepkg.Int("tool_count", status.ToolCount))
			}
			progress.Complete()
			fields := []presentation.Field{
				{Label: "issuer", Value: credential.Issuer},
				{Label: "registration", Value: credential.Registration},
				{Label: "scopes", Value: strings.Join(credential.Scopes, " ")},
				{Label: "health", Value: status.Health},
			}
			if !credential.ExpiresAt.IsZero() {
				fields = append(fields, presentation.Field{Label: "expires", Value: credential.ExpiresAt.Format(time.RFC3339)})
			}
			renderEntityMutationSuccess(cmd, "Authorization stored", server.ID, fields...)
			return nil
		},
	}
	command.Flags().StringVar(&issuer, "issuer", "", "authorization server issuer when the resource advertises multiple issuers")
	command.Flags().StringVar(&clientID, "client-id", "", "pre-registered OAuth client ID")
	command.Flags().StringVar(&clientSecretEnv, "client-secret-env", "", "environment variable containing a pre-registered client secret")
	command.Flags().StringVar(&clientMetadataURL, "client-metadata-url", "", "Client ID Metadata Document URL")
	command.Flags().StringVar(&extraScope, "scope", "", "additional OAuth scopes for this login")
	command.Flags().BoolVar(&noOpen, "no-open", false, "print the authorization URL without opening a browser")
	command.Flags().DurationVar(&timeout, "timeout", 5*time.Minute, "OAuth login timeout")
	return command
}

func upstreamServerAuthStatusCommand() *cobra.Command {
	var asJSON bool
	command := &cobra.Command{
		Use:               "status <id>",
		Short:             "Show OAuth authorization status without secrets",
		Args:              cobra.ExactArgs(1),
		ValidArgsFunction: completeUpstreamID,
		RunE: func(cmd *cobra.Command, args []string) error {
			logCommandVerbose(cmd, "OAUTH", "oauth.status.loading", "Loading upstream OAuth authorization state", logger.WithVerbose("server", args[0]))
			manager, err := loadUpstreamManagerForCommand(cmd)
			if err != nil {
				return err
			}
			if _, ok := manager.Get(args[0]); !ok {
				return &upstreamServerNotFoundError{ServerID: args[0]}
			}
			status, err := oauthStoreForCommand(cmd).Status(args[0])
			if err != nil {
				return err
			}
			if asJSON {
				return writeResultJSON(cmd, status)
			}
			renderUpstreamOAuthStatus(commandPresenter(cmd), status)
			return nil
		},
	}
	addJSONResultFlag(command, &asJSON)
	return command
}

func renderUpstreamOAuthStatus(presenter *presentation.Presenter, status mcpoauth.Status) {
	if !status.Configured {
		presenter.StateSection(presentation.StatusInactive, "Not authorized")
		presenter.Subsection(status.ServerID)
		return
	}
	presenter.StateSection(presentation.StatusSuccess, "Authorization configured")
	presenter.Subsection(status.ServerID)
	fields := []presentation.Field{
		{Label: "issuer", Value: status.Issuer},
		{Label: "registration", Value: status.Registration},
		{Label: "scopes", Value: strings.Join(status.Scopes, " ")},
		{Label: "refresh", Value: status.HasRefreshToken},
	}
	if status.ExpiresAt != nil {
		fields = append(fields, presentation.Field{Label: "expires", Value: status.ExpiresAt.Format(time.RFC3339)})
	}
	presenter.NestedFields(fields...)
}

func upstreamServerAuthLogoutCommand() *cobra.Command {
	return &cobra.Command{
		Use:               "logout <id>",
		Short:             "Delete stored OAuth credentials for an Upstream server",
		Args:              cobra.ExactArgs(1),
		ValidArgsFunction: completeUpstreamID,
		RunE: func(cmd *cobra.Command, args []string) error {
			logCommandVerbose(cmd, "OAUTH", "oauth.authorization.removing", "Removing upstream OAuth authorization", logger.WithVerbose("server", args[0]))
			manager, err := loadUpstreamManagerForCommand(cmd)
			if err != nil {
				return err
			}
			if _, ok := manager.Get(args[0]); !ok {
				return &upstreamServerNotFoundError{ServerID: args[0]}
			}
			if err := oauthStoreForCommand(cmd).Delete(args[0]); err != nil {
				return err
			}
			disconnectSpan := tracepkg.Start(cmd.Context(), "OAUTH", "oauth.logout.disconnect", "Disconnecting upstream after OAuth authorization removal", tracepkg.String("server", args[0]))
			if err := manager.Disconnect(args[0]); err != nil {
				disconnectSpan.FailMessage("Upstream disconnect after OAuth logout failed", err)
				return err
			}
			disconnectSpan.EndMessage("Upstream disconnected after OAuth logout", tracepkg.Bool("credential_invalidated", true))
			renderEntityMutationSuccess(cmd, "Authorization removed", args[0])
			return nil
		},
	}
}

func oauthStoreForCommand(cmd *cobra.Command) *mcpoauth.Store {
	return mcpoauth.NewStore(mcpoauth.Path()).SetTraceObserver(tracepkg.ObserverFromContext(cmd.Context()))
}
