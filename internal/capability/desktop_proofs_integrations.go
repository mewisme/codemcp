package capability

const (
	proofTunnelOwnerTest   = "internal/runtime/desktoptransport/tunnel_remote_admin_owner_test.go#TestDesktopTunnelManagementThroughGoOwnerWithRemoteControlPlane"
	proofIntegrationsFile  = "internal/runtime/desktoptransport/integration_owner_actions_test.go"
	proofTunnelSources     = "internal/application/tunnel.go; internal/application/remote_operator.go; internal/runtime/desktoptransport/operations.go; internal/runtime/desktoptransport/tunnel_credentials.go; desktop/src/operator/openai-admin/model.ts; desktop/src/operator/openai-admin/index.tsx"
	proofOpenAIAdminUI     = "desktop/src/operator/openai-admin/index.test.tsx"
	proofOpenAIAdminModel  = "desktop/src/operator/openai-admin/model.test.ts"
	proofIntegrationsUI    = "desktop/src/operator/integrations/index.test.tsx"
	proofIntegrationsModel = "desktop/src/operator/integrations/model.test.ts"
	proofChatGPTApplicaton = "internal/application/browser_chatgpt_web_test.go"
)

const proofTunnelScope = "Authenticated Desktop target/run/session, the current Go runtime's tunnel configuration and, for remote operations, the configured OpenAI admin scope"

func tunnelProof(availability, input, output, preconditions, progress, reason string, tests ...string) desktopProof {
	return desktopProof{
		ResourceScope: proofTunnelScope,
		Availability:  availability,
		TypedInput:    input,
		TypedOutput:   output,
		Preconditions: preconditions,
		Progress:      progress,
		Source:        proofTunnelSources,
		Tests:         append([]string{proofTunnelOwnerTest}, tests...),
		Reason:        reason,
	}
}

func integrationProof(sources, availability, input, output, preconditions, progress, reason string, tests ...string) desktopProof {
	return desktopProof{
		ResourceScope: "Authenticated Desktop target/run/session and the selected integration's Go owner; no workspace or remote account is implied",
		Availability:  availability,
		TypedInput:    input,
		TypedOutput:   output,
		Preconditions: preconditions,
		Progress:      progress,
		Source:        sources,
		Tests:         tests,
		Reason:        reason,
	}
}

const (
	proofAdminLifecycle = "Go owner reports admin disabled, key missing, pending verification, read-only and manage access distinctly; offline or unconfigured tunnels never claim access"
	proofSyncProgress   = "Synchronous Go result with persisted readback through tunnel.status or tunnel.get; no background polling"
)

var desktopProofsIntegrationsTunnel = map[ID]desktopProof{
	TunnelStatus: tunnelProof(
		"Local read of the Go tunnel configuration; an unconfigured tunnel is never reported connected or ready",
		"tunnel.status {}", "TunnelView with masked runtime/admin key previews and local connection state, never key values",
		"Live Desktop target generation; no remote request is made", "Passive read; readback after enable, disable and use",
		"Safe tunnel view comes from the Go owner and is rendered in the OpenAI administration Local tunnel tab",
		proofOpenAIAdminUI+"#hydration reads Go statuses only; remote list and live doctor require explicit actions"),
	TunnelConfigRead: tunnelProof(
		"Local read of the persisted tunnel configuration through the same safe view as tunnel.status",
		"tunnel.config.read {}", "TunnelView with masked key previews, never key values",
		"Live Desktop target generation; no remote request is made", "Passive read",
		"Configuration read is Go-owned and never discloses the runtime or admin key"),
	TunnelEnable: tunnelProof(
		"Go validates the persisted tunnel runtime configuration before enabling; unconfigured tunnels fail",
		"tunnel.enable {} with confirmed=true", "TunnelView after the Go configuration commit",
		"Explicit Desktop confirmation and a live target generation", proofSyncProgress,
		"Enable is a confirmed Go configuration mutation; local state is read back through tunnel.status",
		proofOpenAIAdminUI+"#confirms security-sensitive login/logout and tunnel changes before Go dispatch"),
	TunnelDisable: tunnelProof(
		"Go disables the tunnel without erasing stored runtime or admin credentials",
		"tunnel.disable {} with confirmed=true", "TunnelView after the Go configuration commit",
		"Explicit Desktop confirmation and a live target generation", proofSyncProgress,
		"Disable is a confirmed Go configuration mutation; credentials remain stored and the state is read back",
		proofOpenAIAdminUI+"#confirms security-sensitive login/logout and tunnel changes before Go dispatch"),
	TunnelConfigure: tunnelProof(
		"Go validates ID, control-plane URL, organization, admin enablement and admin scope; keys are rejected from generic JSON and entered only through the protected native command",
		"tunnel.configure {Runtime?,ClearRuntimeKey?,AdminEnabled?,AdminScope?} with confirmed=true; no key fields",
		"TunnelView with masked key previews", "Explicit Desktop confirmation; an ambiguous admin scope is rejected",
		proofSyncProgress, "Configuration commits through the Go setting owner and credential-bearing requests are denied before any store write",
		"desktop/src-tauri/src/native/mod.rs#tunnel_credentials_use_only_the_protected_request_shape_and_bounds",
		proofOpenAIAdminModel+"#invokes privileged one-time key entry only through trusted native command"),
	TunnelSync: tunnelProof(
		"Go uses the configured tunnel ID and runtime key against the control plane; an unconfigured tunnel fails before any request",
		"tunnel.sync {} with confirmed=true", "Persisted tunnel Metadata from the control plane",
		"Explicit Desktop confirmation and a configured runtime tunnel", proofSyncProgress,
		"Sync is an explicit remote read that refreshes the Go metadata cache",
		proofOpenAIAdminUI+"#confirms security-sensitive login/logout and tunnel changes before Go dispatch"),
	TunnelAdminKeySet: tunnelProof(
		"Only the protected native desktop_tunnel_credential_set entry reaches Go; generic JSON gets unsupported and the operation is advertised as not ready for generic invocation",
		"Native {kind:admin,credential} through desktop.tunnel.credential.set with confirmed=true", "Masked TunnelAdminStatus; stored keys are never echoed",
		"Trusted shell webview, bound target/run/generation and explicit confirmation; blank or oversized keys are rejected", proofSyncProgress,
		"The admin key never reaches React state, logs or JSON results",
		"desktop/src-tauri/src/native/mod.rs#tunnel_credentials_use_only_the_protected_request_shape_and_bounds",
		proofOpenAIAdminModel+"#invokes privileged one-time key entry only through trusted native command"),
	TunnelAdminKeyStatus: tunnelProof(
		proofAdminLifecycle,
		"tunnel.admin.key.status {}", "TunnelAdminStatus {Enabled,KeyConfigured,KeyPreview,Configured,Verified,Scope,Access}",
		"Live Desktop target generation; no remote request is made", "Passive read",
		"Stored access evidence is read from Go and never fabricated from a stored key"),
	TunnelAdminKeyVerify: tunnelProof(
		proofAdminLifecycle,
		"tunnel.admin.key.verify {} with confirmed=true", "TunnelVerifyResult {Count,Scope,Status} with verified Read and Manage access",
		"Explicit Desktop confirmation and a stored admin key with scope", proofSyncProgress,
		"Verification is an explicit remote operation that records real access in the Go configuration",
		proofOpenAIAdminUI+"#hydration reads Go statuses only; remote list and live doctor require explicit actions"),
	TunnelAdminKeyRemove: tunnelProof(
		"Go removes only the stored admin key; status readback shows it is no longer configured and later remote operations fail",
		"tunnel.admin.key.remove {} with confirmed=true", "TunnelAdminStatus after removal",
		"Explicit Desktop confirmation", proofSyncProgress,
		"Removal is read back through tunnel.admin.key.status",
		proofOpenAIAdminModel+"#invokes privileged one-time key entry only through trusted native command"),
	TunnelList: tunnelProof(
		"Remote inventory requires a verified admin key with Manage access; pending, disabled, unconfigured and read-only states are denied before any request; an empty result stays empty",
		"tunnel.list {}", "Managed tunnel Metadata list persisted to the Go metadata cache",
		"Explicit user request (never health polling) and verified Manage access", "Explicit refresh only",
		"Remote inventory is loaded only by the Load remote action",
		proofOpenAIAdminUI+"#hydration reads Go statuses only; remote list and live doctor require explicit actions",
		proofOpenAIAdminUI+"#does not offer remote list or management with only read access"),
	TunnelGet: tunnelProof(
		"Go fetches one managed tunnel with Read or Manage access; foreign, path-like and empty IDs fail closed without caching metadata",
		"tunnel.get {ID}", "ManagedTunnelResult {Metadata}", "Verified admin Read access and a valid tunnel ID", proofSyncProgress,
		"Get is also the readback used after update and delete",
		proofOpenAIAdminModel+"#remote list is explicit and deletion must revalidate the selected remote ID"),
	TunnelCreate: tunnelProof(
		"Go requires verified Manage access and the configured admin scope; read-only and pending admin keys are denied before any request",
		"tunnel.create {Request:{Name,Description,TenantIDs,WorkspaceIDs,OrganizationIDs}} with confirmed=true", "ManagedTunnelResult {Metadata}",
		"Explicit Desktop confirmation and verified Manage access", proofSyncProgress,
		"Created tunnels are cached by Go and read back through tunnel.get",
		proofOpenAIAdminModel+"#resource create requires scoped authorization and use delegates key generation to Go"),
	TunnelUpdate: tunnelProof(
		"Go requires verified Manage access; read-only access is denied before any request",
		"tunnel.update {ID,Request:{Name?,Description?}} with confirmed=true", "ManagedTunnelResult {Metadata}",
		"Explicit Desktop confirmation and verified Manage access", proofSyncProgress,
		"Update is read back through tunnel.get from the control plane",
		proofOpenAIAdminModel+"#remote list is explicit and deletion must revalidate the selected remote ID"),
	TunnelDelete: tunnelProof(
		"Go requires verified Manage access; deleting a tunnel that is not the selected one never clears the selected runtime configuration",
		"tunnel.delete {ID,ClearConfig?} with confirmed=true", "ManagedTunnelResult {Metadata,Cleared}",
		"Explicit Desktop confirmation, verified Manage access and a UI revalidation of the selected remote ID", proofSyncProgress,
		"Deletion removes cached metadata and, only for the selected tunnel, the local runtime selection",
		proofOpenAIAdminModel+"#remote list is explicit and deletion must revalidate the selected remote ID"),
	TunnelUse: tunnelProof(
		"Go selects the tunnel with the stored runtime key or, only after explicit acknowledgement, a key it generates and stores itself; a missing key without generation is a typed error and the generic runtime_api_key field is rejected",
		"tunnel.use {ID,AutoGenerateRuntimeKey?} with confirmed=true; no key fields", "ManagedTunnelResult {Metadata,Configured}; the generated key never leaves Go",
		"Explicit Desktop confirmation and verified Manage access when generating", proofSyncProgress,
		"The runtime key is persisted by Go and read back as a masked preview",
		proofOpenAIAdminUI+"#selects a tunnel with a stored runtime key without generation and requires acknowledgement otherwise",
		proofOpenAIAdminModel+"#resource create requires scoped authorization and use delegates key generation to Go"),

	IntegrationBrowserStatus: integrationProof(
		"internal/application/browser_integration.go; desktop/src/operator/openai-admin/index.tsx; desktop/src/operator/openai-admin/model.ts",
		"Passive detection of the managed browser; an absent or unusable browser is reported as such",
		"integration.browser.status {}", "BrowserIntegrationStatus", "Live Desktop target generation; no browser is launched", "Passive read",
		"Browser status is read from Go only and never implies native WebView readiness",
		proofChatGPTApplicaton+"#TestBrowserIntegrationStatusDistinguishesUnavailableAndRunning",
		proofChatGPTApplicaton+"#TestBrowserIntegrationStatusIsPassiveAndDoctorUsesExplicitVerification",
		proofIntegrationsFile+"#TestDesktopBrowserAndChatGPTWebActionsAreExplicitConfirmedAndNeverFabricateLogin",
		proofOpenAIAdminUI+"#hydration reads Go statuses only; remote list and live doctor require explicit actions"),
	IntegrationBrowserDoctor: integrationProof(
		"internal/application/browser_integration.go; desktop/src/operator/openai-admin/index.tsx; desktop/src/operator/openai-admin/model.ts",
		"Doctor runs only when the user requests it; an absent browser reports failed checks",
		"integration.browser.doctor {}", "BrowserDoctorResult with sanitized checks", "Explicit user request", "Synchronous diagnostics",
		"Doctor output is bounded and rendered as sanitized check results",
		proofChatGPTApplicaton+"#TestBrowserIntegrationStatusIsPassiveAndDoctorUsesExplicitVerification",
		"desktop/src/operator/openai-admin/browser-readiness-contract.test.tsx#reads passive Go browser state and triggers doctor only on an explicit click"),
	IntegrationChatGPTWebStatus: integrationProof(
		"internal/application/chatgpt_web.go; desktop/src/operator/openai-admin/index.tsx; desktop/src/operator/openai-admin/model.ts",
		"Passive Go state; a missing browser or profile never yields an authenticated state",
		"integration.chatgpt-web.status {}", "ChatGPT Web status with enabled, authenticated, surface and profile evidence", "Live Desktop target generation; no login or browser start", "Passive read",
		"Go profile evidence does not verify native WebView placement",
		proofChatGPTApplicaton+"#TestChatGPTWebStatusIsPassive",
		proofIntegrationsFile+"#TestDesktopBrowserAndChatGPTWebActionsAreExplicitConfirmedAndNeverFabricateLogin",
		proofOpenAIAdminUI+"#hydration reads Go statuses only; remote list and live doctor require explicit actions"),
	IntegrationChatGPTWebLogin: integrationProof(
		"internal/application/chatgpt_web.go; internal/runtime/desktoptransport/operations.go; desktop/src/operator/openai-admin/index.tsx; desktop/src/operator/openai-admin/model.ts",
		"Go refuses login when the integration is disabled, the browser is unavailable, an agent holds a lease or another owner holds the profile",
		"integration.chatgpt-web.login {} with confirmed=true", "ChatGPT Web status after the managed login", "Explicit Desktop confirmation", "Long-running request with a bounded timeout; every administration action is disabled while it is in flight",
		"Login never fabricates an authenticated state",
		proofChatGPTApplicaton+"#TestChatGPTWebLoginRejectsActiveAgentBeforeInteractiveLaunch",
		proofChatGPTApplicaton+"#TestChatGPTWebLoginAndLogoutRespectExternalProfileOwner",
		proofIntegrationsFile+"#TestDesktopBrowserAndChatGPTWebActionsAreExplicitConfirmedAndNeverFabricateLogin",
		proofOpenAIAdminUI+"#disables every administration action while managed login is in flight"),
	IntegrationChatGPTWebLogout: integrationProof(
		"internal/application/chatgpt_web.go; internal/runtime/desktoptransport/operations.go; desktop/src/operator/openai-admin/index.tsx; desktop/src/operator/openai-admin/model.ts",
		"Go removes only the CodeMCP-owned profile and rejects logout while agent tabs are active unless forced",
		"integration.chatgpt-web.logout {Force:boolean} with confirmed=true", "ChatGPT Web status after logout", "Explicit Desktop confirmation; force requires a dedicated confirmation naming interruption of agents and leases", "Synchronous Go result",
		"Ordinary profiles are never touched",
		proofChatGPTApplicaton+"#TestChatGPTWebLogoutDeletesOnlyCodeMCPOwnedProfile",
		proofChatGPTApplicaton+"#TestChatGPTWebLogoutRejectsActiveOwnedBrowserWithoutForce",
		proofChatGPTApplicaton+"#TestChatGPTWebForceLogoutDropsClosedOwnedManager",
		proofIntegrationsFile+"#TestDesktopBrowserAndChatGPTWebActionsAreExplicitConfirmedAndNeverFabricateLogin",
		proofOpenAIAdminUI+"#forces logout only after a confirmation that names the agent and lease interruption"),
	IntegrationChatGPTWebDoctor: integrationProof(
		"internal/application/chatgpt_web.go; desktop/src/operator/openai-admin/index.tsx; desktop/src/operator/openai-admin/model.ts",
		"Live verification runs only on explicit request and returns readiness only",
		"integration.chatgpt-web.doctor {}", "Sanitized doctor checks and live_verified", "Explicit user request", "Bounded synchronous diagnostics",
		"Doctor never returns profile content",
		proofChatGPTApplicaton+"#TestChatGPTWebDoctorLiveVerificationReturnsOnlyReadiness",
		proofOpenAIAdminModel+"#keeps browser and ChatGPT doctor explicit and preserves Go authorization/confirmation"),
	IntegrationCFProbe: integrationProof(
		"internal/application/cf_tunnel.go; desktop/src/operator/integrations/model.ts; desktop/src/operator/integrations/index.tsx",
		"Linked Go Cloudflare module probe; reports an unavailable asset truthfully",
		"integration.cf.probe {}", "Cloudflare ProbeResult with status", "Explicit user request; status reads never probe", "Synchronous probe",
		"Standalone install, update and remove stay unavailable on Desktop",
		proofIntegrationsFile+"#TestDesktopCloudflareProbeIsExplicitAndStandaloneAssetActionsStayUnavailable",
		proofIntegrationsModel+"#invokes RTK enable/install and only CF probe through exact authorized capabilities"),
	IntegrationRTKInstall: integrationProof(
		"internal/application/rtk.go; internal/integrations/rtk/managed.go; internal/runtime/desktoptransport/operations.go; desktop/src/operator/integrations/model.ts; desktop/src/operator/integrations/index.tsx",
		"Go downloads the pinned managed asset, checks its checksum and signature and activates it only when valid; a tampered or mismatching archive is refused and nothing is activated",
		"integration.rtk.install {} with confirmed=true", "RTK InstallResult {Status,Path,Installed,AlreadyInstalled}; a repeat install reuses the verified asset",
		"Explicit Desktop confirmation; the confirmation names the download and checksum verification", "Synchronous install; the UI reports success only after Go verifies the installed executable",
		"Installed state is read back through integration.rtk.status as a verified managed executable",
		proofIntegrationsFile+"#TestDesktopManagedExecutableInstallIsConfirmedVerifiedAndNeverActivatesUnverifiedAssets",
		"internal/runtime/desktoptransport/integration_managed_install_test.go#TestDesktopManagedInstallThroughGoOwnerActivatesAndVerifiesLocalReleaseFixture",
		proofIntegrationsUI+"#requires confirmation before managed binary installation",
		proofIntegrationsModel+"#never reports success for an unverified managed install and describes PATH resolution without installing"),
	IntegrationCodeGraphInstall: integrationProof(
		"internal/application/codegraph.go; internal/integrations/codegraph/runtime.go; internal/runtime/desktoptransport/operations.go; desktop/src/operator/integrations/model.ts; desktop/src/operator/integrations/index.tsx",
		"Go downloads the pinned managed asset tree, checks its checksum and activates it only when valid; a mismatching archive is refused and nothing is activated",
		"integration.codegraph.install {} with confirmed=true", "CodeGraph InstallResult {Status,Path,Installed,AlreadyInstalled}",
		"Explicit Desktop confirmation; workspace index administration stays in Workspaces", "Synchronous install; the UI reports success only after Go verifies the installed executable",
		"Installed state is read back through integration.codegraph.status as a verified managed executable",
		proofIntegrationsFile+"#TestDesktopManagedExecutableInstallIsConfirmedVerifiedAndNeverActivatesUnverifiedAssets",
		"internal/runtime/desktoptransport/integration_managed_install_test.go#TestDesktopManagedInstallThroughGoOwnerActivatesAndVerifiesLocalReleaseFixture",
		proofIntegrationsModel+"#never reports success for an unverified managed install and describes PATH resolution without installing"),
	IntegrationRTKProbe: integrationProof(
		"internal/application/rtk.go; desktop/src/operator/integrations/model.ts; desktop/src/operator/integrations/index.tsx",
		"Go probes the resolved RTK executable; without one the owner returns an error instead of readiness",
		"integration.rtk.probe {}", "RTK ProbeResult {Status,Path,Version}", "Explicit user request", "Synchronous probe",
		"Probe never runs on mount or status read",
		proofIntegrationsFile+"#TestDesktopManagedExecutableInstallIsConfirmedVerifiedAndNeverActivatesUnverifiedAssets",
		proofIntegrationsFile+"#TestDesktopPathExecutableResolutionAndProbeUseOwnerOnPOSIX",
		proofIntegrationsUI+"#shows separate list/inspector panes, does not imply readiness from enabled config"),
	IntegrationRTKInstallGlobal: integrationProof(
		"internal/application/rtk.go; desktop/src/operator/integrations/model.ts; desktop/src/operator/integrations/index.tsx",
		"Go inspects PATH for an existing executable and never installs or downloads",
		"integration.rtk.install.global {}", "GlobalResolutionResult {Available,Path,ManagedRecommended}", "No confirmation; labelled Use/inspect PATH executable", "Synchronous resolution",
		"An empty PATH reports unavailable and nothing is installed",
		proofIntegrationsFile+"#TestDesktopManagedExecutableInstallIsConfirmedVerifiedAndNeverActivatesUnverifiedAssets",
		proofIntegrationsFile+"#TestDesktopPathExecutableResolutionAndProbeUseOwnerOnPOSIX",
		proofIntegrationsUI+"#labels global resolution as a PATH inspection and never installs"),
	IntegrationCodeGraphProbe: integrationProof(
		"internal/application/codegraph.go; desktop/src/operator/integrations/model.ts; desktop/src/operator/integrations/index.tsx",
		"Go probes the resolved CodeGraph executable; without one the owner returns an error instead of readiness",
		"integration.codegraph.probe {}", "CodeGraph ProbeResult {Status,Path,Version}", "Explicit user request", "Synchronous probe",
		"Probe never runs on mount or status read",
		proofIntegrationsFile+"#TestDesktopManagedExecutableInstallIsConfirmedVerifiedAndNeverActivatesUnverifiedAssets",
		proofIntegrationsFile+"#TestDesktopPathExecutableResolutionAndProbeUseOwnerOnPOSIX",
		"internal/application/codegraph_test.go#TestCodeGraphServiceProbesSystemSymlinkThroughCanonicalRuntime"),
	IntegrationCodeGraphInstallGlobal: integrationProof(
		"internal/application/codegraph.go; desktop/src/operator/integrations/model.ts; desktop/src/operator/integrations/index.tsx",
		"Go inspects PATH for an existing executable and never installs or downloads",
		"integration.codegraph.install.global {}", "GlobalResolutionResult {Available,Path,ManagedRecommended}", "No confirmation; labelled Use/inspect PATH executable", "Synchronous resolution",
		"An empty PATH reports unavailable and nothing is installed",
		proofIntegrationsFile+"#TestDesktopManagedExecutableInstallIsConfirmedVerifiedAndNeverActivatesUnverifiedAssets",
		proofIntegrationsModel+"#never reports success for an unverified managed install and describes PATH resolution without installing"),
	IntegrationTypeSafeProbe: integrationProof(
		"internal/application/typesafe.go; desktop/src/operator/integrations/model.ts; desktop/src/operator/integrations/index.tsx",
		"Go probes the provider with the stored credential only; a missing key or provider failure is a sanitized error",
		"integration.typesafe.probe {}", "TypeSafeProbeResult {Status,Provider,ErrorCategory}", "Explicit user request; the environment key is ignored", "Synchronous probe",
		"Status and local doctor never reach the provider",
		proofIntegrationsFile+"#TestDesktopTypeSafeProbeIsExplicitAndUsesStoredCredentialOnly",
		"internal/application/typesafe_test.go#TestTypeSafeStatusMutationAndProbeAreExplicit"),

	UpstreamAuthLogin: integrationProof(
		"internal/application/remote_operator.go; internal/oauth/flow.go; desktop/src/operator/upstream/model.ts; desktop/src/operator/upstream/index.tsx",
		"Go refuses unknown servers, non-HTTP transports, disabled OAuth, static bearer or Authorization conflicts and the retired redirect_origin",
		"upstream.server.auth.login {id}", "FlowSession {session_id,authorization_url,expires_at} using the manual loopback redirect", "A selected HTTP upstream server with managed OAuth", "Synchronous; the user completes authorization in an external browser",
		"No access or refresh token is returned",
		"internal/runtime/desktoptransport/upstream_oauth_owner_test.go#TestDesktopUpstreamOAuthManualFlowUsesGoAuthorityAndNeverExposesCredentials",
		"internal/application/remote_operator_oauth_test.go#TestUpstreamOAuthManualCallbackDispatchUsesGoAuthorityWithoutAdminHTTP",
		"desktop/src/operator/upstream/model.test.ts#keeps OAuth manual, validates URL and passes callback only to Go"),
	UpstreamAuthComplete: integrationProof(
		"internal/application/remote_operator.go; internal/oauth/flow.go; desktop/src/operator/upstream/model.ts; desktop/src/operator/upstream/index.tsx",
		"Go rejects cross-server, unknown, expired and replayed callbacks; credentials are stored only after the state and issuer match",
		"upstream.server.auth.complete {id,session_id,callback_url}", "OAuth Status {server_id,configured,has_refresh_token,expired}; the callback and tokens are never echoed", "A pending Go flow session for the same selected server", "Synchronous completion",
		"The pasted callback is cleared immediately and sent only to the selected current server",
		"internal/runtime/desktoptransport/upstream_oauth_owner_test.go#TestDesktopUpstreamOAuthManualFlowUsesGoAuthorityAndNeverExposesCredentials",
		"desktop/src/operator/upstream/index.test.tsx#never carries an authorization session or pasted callback to another selected server",
		"desktop/src/operator/upstream/index.test.tsx#shows only a generic message when Go rejects a callback and keeps credentials out of the DOM"),
	UpstreamAuthLogout: integrationProof(
		"internal/application/remote_operator.go; desktop/src/operator/upstream/model.ts; desktop/src/operator/upstream/index.tsx",
		"Go deletes the stored OAuth credentials for the selected server only and the operation is idempotent",
		"upstream.server.auth.logout {id} with confirmed=true", "OAuth Status with configured=false", "Explicit Desktop confirmation", "Synchronous Go result",
		"Credentials of other servers are untouched",
		"internal/runtime/desktoptransport/upstream_oauth_owner_test.go#TestDesktopUpstreamOAuthManualFlowUsesGoAuthorityAndNeverExposesCredentials",
		"desktop/src/operator/upstream/auth-readiness.test.tsx#keeps offline OAuth unconfigured and requires explicit confirmation for logout"),
}
