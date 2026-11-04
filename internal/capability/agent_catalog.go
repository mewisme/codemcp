package capability

const (
	AgentComplete                   ID = "agent.complete"
	AgentClaim                      ID = "agent.claim"
	AgentCheckpoint                 ID = "agent.checkpoint"
	AgentReasoning                  ID = "agent.reasoning"
	AgentReasoningRead              ID = "agent.reasoning.read"
	AgentSpawn                      ID = "agent.spawn"
	AgentList                       ID = "agent.list"
	AgentWait                       ID = "agent.wait"
	AgentSend                       ID = "agent.send"
	AgentCancel                     ID = "agent.cancel"
	AgentStatusRead                 ID = "agent.status.read"
	AgentWebViewTrace               ID = "agent.webview.trace"
	AgentWebViewDebugSession        ID = "agent.webview.debug.session"
	AgentWebViewDebugQuery          ID = "agent.webview.debug.query"
	AgentWebViewDebugAction         ID = "agent.webview.debug.action"
	AgentWebViewDebugCapture        ID = "agent.webview.debug.capture"
	FileReadText                    ID = "file.read.text"
	FileReadBinary                  ID = "file.read.binary"
	FileReadBatch                   ID = "file.read.batch"
	FileWriteText                   ID = "file.write.text"
	FileWriteBinary                 ID = "file.write.binary"
	FileEdit                        ID = "file.edit"
	FileMultiEdit                   ID = "file.edit.batch"
	FileReplaceRegex                ID = "file.replace.regex"
	FileCopy                        ID = "file.copy"
	FileMove                        ID = "file.move"
	FileDelete                      ID = "file.delete"
	DirectoryList                   ID = "directory.list"
	DirectoryTree                   ID = "directory.tree"
	DirectoryCreate                 ID = "directory.create"
	DirectoryDelete                 ID = "directory.delete"
	TempDirectoryCreate             ID = "directory.temp.create"
	TempDirectoryRelease            ID = "directory.temp.release"
	SearchGlob                      ID = "search.glob"
	SearchGrep                      ID = "search.grep"
	WorkspaceAllowedDirectoriesList ID = "workspace.allowed-directories.list"
	WorkspaceStatusRead             ID = "workspace.status.read"
	WorkspaceContainerContext       ID = "workspace.container.context"
	GitStatusRead                   ID = "git.status.read"
	GitDiffRead                     ID = "git.diff.read"
	GitLogRead                      ID = "git.log.read"
	GitBranch                       ID = "git.branch"
	GitAdd                          ID = "git.add"
	GitCommit                       ID = "git.commit"
	GitCheckout                     ID = "git.checkout"
	GitReset                        ID = "git.reset"
	GitRestore                      ID = "git.restore"
	GitStash                        ID = "git.stash"
	GitPull                         ID = "git.pull"
	GitPush                         ID = "git.push"
	ShellStatusRead                 ID = "shell.status.read"
	ShellReset                      ID = "shell.reset"
	ShellRun                        ID = "shell.run"
	ProcessStart                    ID = "process.start"
	ProcessStatus                   ID = "process.status"
	ProcessOutput                   ID = "process.output"
	ProcessStop                     ID = "process.stop"
	ProcessClearFinished            ID = "process.clear.finished"
	NodeREPL                        ID = "node.repl"
	SkillList                       ID = "skill.list"
	SkillLoad                       ID = "skill.load"
	SkillCatalog                    ID = "skill.catalog"
	SkillRevisionLoad               ID = "skill.revision.load"
	InstructionRuleCreate           ID = "instruction.rule.create"
	InstructionSkillCreate          ID = "instruction.skill.create"
	PlanCreate                      ID = "plan.create"
	PlanTaskCheckpoint              ID = "plan.task.checkpoint"
	PlanQueuePreview                ID = "plan.queue.preview"
	PlanSchedulingSet               ID = "plan.scheduling.set"
	PlanExecutionSet                ID = "plan.execution.set"
	PlanQueueOverride               ID = "plan.queue.override"
	PlanLeaseRecover                ID = "plan.lease.recover"
	PlanInterruptRequest            ID = "plan.interrupt.request"
	PlanInterruptAcknowledge        ID = "plan.interrupt.acknowledge"
	PlanInterruptInspect            ID = "plan.interrupt.inspect"
	PlanInterruptCancel             ID = "plan.interrupt.cancel"
	PlanArchive                     ID = "plan.archive"
	AgentPromptList                 ID = "agent.prompt.list"
	AgentPromptGet                  ID = "agent.prompt.get"
	AgentPromptResolve              ID = "agent.prompt.resolve"
	AgentPromptCreate               ID = "agent.prompt.create"
	AgentPromptUpdate               ID = "agent.prompt.update"
	AgentPromptDelete               ID = "agent.prompt.delete"
	RulesLoadPath                   ID = "rules.path.load"
	RulesLoad                       ID = "rules.load"
	RulesAcknowledge                ID = "rules.acknowledge"
	MemoryRemember                  ID = "memory.remember"
	MemoryGet                       ID = "memory.get"
	MemorySearch                    ID = "memory.search"
	MemoryForget                    ID = "memory.forget"
	MemoryOptimize                  ID = "memory.optimize"
	PatchApply                      ID = "patch.apply"
	HistoryRewind                   ID = "history.rewind"
	UpstreamCall                    ID = "upstream.call"
	IntegrationPonytailTurn         ID = "integration.ponytail.turn"
	IntegrationCavemanTurn          ID = "integration.caveman.turn"
	IntegrationCavemanLocalRead     ID = "integration.caveman.local.read"
	IntegrationCavemanLocalSuggest  ID = "integration.caveman.local.suggest"
	IntegrationFanoutTurn           ID = "integration.fanout.turn"
	IntegrationCodeGraphExplore     ID = "integration.codegraph.explore"
	AgentConfigList                 ID = "agent.config.list"
	AgentConfigGet                  ID = "agent.config.get"
	AgentConfigSet                  ID = "agent.config.set"
	CLICommandResolve               ID = "cli.command.resolve"
	ScreenshotCapture               ID = "screenshot.capture"
)

var mcpToolBindings = map[ID][]string{
	ScreenshotCapture:               {"screenshot"},
	CLICommandResolve:               {"cli_command_resolve"},
	AgentComplete:                   {"agent_complete"},
	AgentClaim:                      {"agent_claim"},
	AgentCheckpoint:                 {"agent_checkpoint"},
	AgentReasoning:                  {"agent_reasoning"},
	AgentReasoningRead:              {"agent_reasoning_read"},
	AgentSpawn:                      {"agent_spawn"},
	AgentList:                       {"agent_list"},
	AgentWait:                       {"agent_wait"},
	AgentSend:                       {"agent_send"},
	AgentCancel:                     {"agent_cancel"},
	AgentWebViewTrace:               {"agent_webview_trace"},
	AgentWebViewDebugSession:        {"webview_debug_session"},
	AgentWebViewDebugQuery:          {"webview_debug_query"},
	AgentWebViewDebugAction:         {"webview_debug_action"},
	AgentWebViewDebugCapture:        {"webview_debug_capture"},
	VersionAbout:                    {"get_version"},
	WorkspaceList:                   {"workspace_list"},
	WorkspaceContainerList:          {"workspace_container_list"},
	WorkspaceContainerShow:          {"workspace_container_status"},
	ProjectContextRead:              {"project_context"},
	UpstreamServerList:              {"upstream_servers"},
	UpstreamServerTools:             {"upstream_tools"},
	AgentStatusRead:                 {"agent_status"},
	FileReadText:                    {"read_text_file"},
	FileReadBinary:                  {"read_file_base64"},
	FileReadBatch:                   {"read_files"},
	FileWriteText:                   {"write_file"},
	FileWriteBinary:                 {"write_file_base64"},
	FileEdit:                        {"edit_file"},
	FileMultiEdit:                   {"multi_edit"},
	FileReplaceRegex:                {"replace_regex"},
	FileCopy:                        {"copy_file"},
	FileMove:                        {"move_file"},
	FileDelete:                      {"delete_file"},
	DirectoryList:                   {"list_directory"},
	DirectoryTree:                   {"directory_tree"},
	DirectoryCreate:                 {"create_directory"},
	DirectoryDelete:                 {"delete_directory"},
	TempDirectoryCreate:             {"create_temp_directory"},
	TempDirectoryRelease:            {"release_temp_directory"},
	SearchGlob:                      {"glob"},
	SearchGrep:                      {"grep"},
	WorkspaceAllowedDirectoriesList: {"list_allowed_directories"},
	WorkspaceStatusRead:             {"workspace_status"},
	WorkspaceContainerContext:       {"workspace_container_context"},
	GitStatusRead:                   {"git_status"},
	GitDiffRead:                     {"git_diff"},
	GitLogRead:                      {"git_log"},
	GitBranch:                       {"git_branch"},
	GitAdd:                          {"git_add"},
	GitCommit:                       {"git_commit"},
	GitCheckout:                     {"git_checkout"},
	GitReset:                        {"git_reset"},
	GitRestore:                      {"git_restore"},
	GitStash:                        {"git_stash"},
	GitPull:                         {"git_pull"},
	GitPush:                         {"git_push"},
	ShellStatusRead:                 {"shell_status"},
	ShellReset:                      {"shell_reset"},
	ShellRun:                        {"run_command"},
	ProcessStart:                    {"start_process"},
	ProcessStatus:                   {"process_status"},
	ProcessOutput:                   {"process_output"},
	ProcessStop:                     {"stop_process"},
	ProcessClearFinished:            {"clear_processes"},
	NodeREPL:                        {"node_repl"},
	SkillList:                       {"list_skills"},
	SkillLoad:                       {"load_skill"},
	SkillCatalog:                    {"skill_catalog"},
	SkillRevisionLoad:               {"load_skill_revision"},
	InstructionRuleCreate:           {"create_rule"},
	InstructionSkillCreate:          {"create_skill"},
	PlanCreate:                      {"create_plan"},
	PlanTaskCheckpoint:              {"update_plan_tasks"},
	PlanQueuePreview:                {"preview_plan_queue"},
	PlanSchedulingSet:               {"set_plan_scheduling"},
	PlanExecutionSet:                {"set_plan_execution"},
	PlanQueueOverride:               {"authorize_plan_queue_override"},
	PlanLeaseRecover:                {"recover_plan_execution_lease"},
	PlanInterruptRequest:            {"request_plan_interrupt"},
	PlanInterruptAcknowledge:        {"acknowledge_plan_interrupt"},
	PlanInterruptInspect:            {"inspect_plan_interrupt"},
	PlanInterruptCancel:             {"cancel_plan_interrupt"},
	PlanArchive:                     {"archive_plan"},
	AgentPromptList:                 {"list_prompts"},
	AgentPromptGet:                  {"get_prompt"},
	AgentPromptResolve:              {"resolve_prompt_invocation"},
	AgentPromptCreate:               {"create_prompt"},
	AgentPromptUpdate:               {"update_prompt"},
	AgentPromptDelete:               {"delete_prompt"},
	RulesLoadPath:                   {"load_path_rules"},
	RulesLoad:                       {"load_rules"},
	RulesAcknowledge:                {"ack_rules"},
	MemoryRemember:                  {"remember"},
	MemoryGet:                       {"memory_get"},
	MemorySearch:                    {"memory_search"},
	MemoryForget:                    {"forget"},
	MemoryOptimize:                  {"optimize_memory"},
	PatchApply:                      {"apply_patch"},
	HistoryRewind:                   {"rewind"},
	UpstreamCall:                    {"upstream_call"},
	IntegrationPonytailTurn:         {"ponytail_turn"},
	IntegrationCavemanTurn:          {"caveman_turn"},
	IntegrationCavemanLocalRead:     {"caveman_local_read"},
	IntegrationCavemanLocalSuggest:  {"caveman_local_suggest"},
	IntegrationFanoutTurn:           {"fanout_turn"},
	IntegrationCodeGraphExplore:     {"codegraph_explore"},
	AgentConfigList:                 {"config_list"},
	AgentConfigGet:                  {"config_get"},
	AgentConfigSet:                  {"config_set"},
}

var plannedMCPToolBindings = map[ID][]string{}

func agentOnlySpecs() []Spec {
	return []Spec{
		agentScreenshotSpec(),
		agentQuerySpec(CLICommandResolve, false),
		agentMutationSpec(AgentComplete, RiskState, false),
		agentMutationSpec(AgentClaim, RiskSensitive, false),
		agentMutationSpec(AgentCheckpoint, RiskState, false),
		agentMutationSpec(AgentReasoning, RiskState, false),
		agentQuerySpec(AgentReasoningRead, false),
		agentMutationSpec(AgentSpawn, RiskState, false),
		agentQuerySpec(AgentList, false),
		agentQuerySpec(AgentWait, false),
		agentMutationSpec(AgentSend, RiskState, false),
		agentMutationSpec(AgentCancel, RiskState, false),
		agentQuerySpec(AgentStatusRead, false),
		agentQuerySpec(AgentWebViewTrace, false),
		agentMutationSpec(AgentWebViewDebugSession, RiskSensitive, false),
		agentQuerySpec(AgentWebViewDebugQuery, false),
		agentMutationSpec(AgentWebViewDebugAction, RiskSensitive, false),
		agentMutationSpec(AgentWebViewDebugCapture, RiskSensitive, false),
		agentQuerySpec(FileReadText, false),
		agentQuerySpec(FileReadBinary, false),
		agentQuerySpec(FileReadBatch, false),
		agentMutationSpec(FileWriteText, RiskState, false),
		agentMutationSpec(FileWriteBinary, RiskState, false),
		agentMutationSpec(FileEdit, RiskState, false),
		agentMutationSpec(FileMultiEdit, RiskState, false),
		agentMutationSpec(FileReplaceRegex, RiskState, false),
		agentMutationSpec(FileCopy, RiskState, false),
		agentMutationSpec(FileMove, RiskState, false),
		agentMutationSpec(FileDelete, RiskDestructive, false),
		agentQuerySpec(DirectoryList, false),
		agentQuerySpec(DirectoryTree, false),
		agentMutationSpec(DirectoryCreate, RiskState, false),
		agentMutationSpec(DirectoryDelete, RiskDestructive, false),
		agentMutationSpec(TempDirectoryCreate, RiskState, false),
		agentMutationSpec(TempDirectoryRelease, RiskState, false),
		agentQuerySpec(SearchGlob, false),
		agentQuerySpec(SearchGrep, false),
		agentQuerySpec(WorkspaceAllowedDirectoriesList, false),
		agentQuerySpec(WorkspaceStatusRead, false),
		agentQuerySpec(WorkspaceContainerContext, false),
		agentQuerySpec(GitStatusRead, false),
		agentQuerySpec(GitDiffRead, false),
		agentQuerySpec(GitLogRead, false),
		agentQuerySpec(GitBranch, false),
		agentMutationSpec(GitAdd, RiskState, false),
		agentMutationSpec(GitCommit, RiskState, false),
		agentMutationSpec(GitCheckout, RiskDestructive, false),
		agentMutationSpec(GitReset, RiskDestructive, false),
		agentMutationSpec(GitRestore, RiskDestructive, false),
		agentMutationSpec(GitStash, RiskState, false),
		agentMutationSpec(GitPull, RiskSensitive, true),
		agentMutationSpec(GitPush, RiskDestructive, true),
		agentQuerySpec(ShellStatusRead, false),
		agentMutationSpec(ShellReset, RiskState, false),
		agentMutationSpec(ShellRun, RiskSensitive, true),
		agentMutationSpec(ProcessStart, RiskSensitive, true),
		agentQuerySpec(ProcessStatus, false),
		agentQuerySpec(ProcessOutput, false),
		agentMutationSpec(ProcessStop, RiskState, false),
		agentMutationSpec(ProcessClearFinished, RiskDestructive, false),
		agentMutationSpec(NodeREPL, RiskSensitive, true),
		agentQuerySpec(SkillList, false),
		agentQuerySpec(SkillLoad, false),
		agentQuerySpec(SkillCatalog, false),
		agentQuerySpec(SkillRevisionLoad, false),
		agentMutationSpec(InstructionRuleCreate, RiskState, false),
		agentMutationSpec(InstructionSkillCreate, RiskState, false),
		agentMutationSpec(PlanCreate, RiskState, false),
		agentMutationSpec(PlanTaskCheckpoint, RiskState, false),
		agentQuerySpec(PlanQueuePreview, false),
		agentMutationSpec(PlanSchedulingSet, RiskState, false),
		agentMutationSpec(PlanExecutionSet, RiskState, false),
		agentMutationSpec(PlanQueueOverride, RiskSensitive, false),
		agentPlanLeaseRecoverySpec(),
		agentMutationSpec(PlanInterruptRequest, RiskSensitive, false),
		agentMutationSpec(PlanInterruptAcknowledge, RiskState, false),
		agentQuerySpec(PlanInterruptInspect, false),
		agentMutationSpec(PlanInterruptCancel, RiskSensitive, false),
		agentPlanArchiveSpec(),
		agentQuerySpec(AgentPromptList, false),
		agentQuerySpec(AgentPromptGet, false),
		agentQuerySpec(AgentPromptResolve, false),
		agentMutationSpec(AgentPromptCreate, RiskState, false),
		agentMutationSpec(AgentPromptUpdate, RiskState, false),
		agentMutationSpec(AgentPromptDelete, RiskDestructive, false),
		agentQuerySpec(RulesLoadPath, false),
		agentQuerySpec(RulesLoad, false),
		agentMutationSpec(RulesAcknowledge, RiskState, false),
		agentMutationSpec(MemoryRemember, RiskState, false),
		agentQuerySpec(MemoryGet, false),
		agentQuerySpec(MemorySearch, false),
		agentMutationSpec(MemoryForget, RiskDestructive, false),
		agentMutationSpec(MemoryOptimize, RiskState, false),
		agentMutationSpec(PatchApply, RiskState, false),
		agentMutationSpec(HistoryRewind, RiskDestructive, false),
		agentMutationSpec(UpstreamCall, RiskSensitive, true),
		agentMutationSpec(IntegrationPonytailTurn, RiskState, false),
		agentMutationSpec(IntegrationCavemanTurn, RiskState, false),
		agentQuerySpec(IntegrationCavemanLocalRead, false),
		agentQuerySpec(IntegrationCavemanLocalSuggest, false),
		agentMutationSpec(IntegrationFanoutTurn, RiskState, false),
		agentQuerySpec(IntegrationCodeGraphExplore, false),
		agentQuerySpec(AgentConfigList, false),
		agentQuerySpec(AgentConfigGet, false),
		agentConfigMutationSpec(AgentConfigSet),
	}
}

func agentScreenshotSpec() Spec {
	spec := agentMutationSpec(ScreenshotCapture, RiskSensitive, true)
	spec.Confirmation = ConfirmationPolicy{Mode: ConfirmationRequired, ControlApproval: true}
	return spec
}

func agentQuerySpec(id ID, openWorld bool) Spec {
	return Spec{
		ID: id, Kind: KindQuery, Audience: AudienceAgent, Authorization: AuthorizationAgent, Risk: RiskNone,
		Confirmation: ConfirmationPolicy{Mode: ConfirmationNone},
		Effects:      SemanticEffects{Key: string(id), ReadOnly: true, Idempotent: true, OpenWorld: openWorld},
	}
}

func agentMutationSpec(id ID, risk MutationRisk, openWorld bool) Spec {
	return Spec{
		ID: id, Kind: KindMutation, Audience: AudienceAgent, Authorization: AuthorizationAgent, Risk: risk,
		Confirmation: ConfirmationPolicy{Mode: ConfirmationNone},
		Effects:      SemanticEffects{Key: string(id), Destructive: risk == RiskDestructive, OpenWorld: openWorld},
	}
}

func agentConfigMutationSpec(id ID) Spec {
	spec := agentMutationSpec(id, RiskSensitive, false)
	spec.Confirmation = ConfirmationPolicy{Mode: ConfirmationRequired, ControlApproval: true}
	return spec
}

func agentPlanLeaseRecoverySpec() Spec {
	spec := agentMutationSpec(PlanLeaseRecover, RiskDestructive, false)
	spec.Confirmation = ConfirmationPolicy{Mode: ConfirmationRequired, ControlApproval: true}
	return spec
}

func agentPlanArchiveSpec() Spec {
	spec := agentMutationSpec(PlanArchive, RiskDestructive, false)
	spec.Confirmation = ConfirmationPolicy{Mode: ConfirmationRequired, ControlApproval: true}
	return spec
}
