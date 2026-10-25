package capability

func auxiliaryOperatorSpecs() []Spec {
	requestStream := auxiliaryStreamSpec(RequestStream)
	requestStream.Audience = AudienceReviewer
	requestStream.Authorization = AuthorizationReviewer
	requestStream.CLI = CLIBinding{CanonicalPath: "request stream"}
	return []Spec{
		auxiliaryCLIQuerySpec(HealthRead, false, "health"),
		auxiliaryCLIQuerySpec(NetworkInterfacesList, false, "network interfaces"),
		auxiliaryCLIQuerySpec(ConfigSnapshotRead, false, "config snapshot"),
		auxiliaryCLIMutationSpec(ConfigPatch, RiskSensitive, false, "config patch"),
		auxiliaryCLIQuerySpec(WorkspaceContainerMembershipList, false, "workspace container membership list"),
		auxiliaryCLIQuerySpec(ProjectContextRead, false, "workspace context"),
		auxiliaryCLIQuerySpec(ToolInventoryRead, false, "tools list"),
		auxiliaryCLIQuerySpec(ExecutionList, false, "execution list"),
		auxiliaryCLIQuerySpec(ExecutionView, false, "execution view"),
		auxiliaryCLIStreamSpec(ExecutionFeed, "execution feed"),
		auxiliaryCLIStreamSpec(ExecutionStream, "execution stream"),
		auxiliaryCLIQuerySpec(ProcessList, false, "process list"),
		auxiliaryCLIQuerySpec(ProcessView, false, "process view"),
		auxiliaryCLIDestructiveSpec(ProcessClear, false, "process clear"),
		requestStream,
		auxiliaryCLIStreamSpec(CompletionFeed, "agent completion feed"),
		auxiliaryCLIQuerySpec(NotificationStatus, false, "notification status"),
		auxiliaryCLIQuerySpec(TunnelConfigRead, false, "tunnel config"),
		auxiliaryCLIStreamSpec(ActivityStream, "activity stream"),
		auxiliaryCLIQuerySpec(ActivityView, false, "activity view"),
		activityCancelSpec(),
	}
}

func activityCancelSpec() Spec {
	spec := auxiliaryMutationSpec(ActivityCancel, RiskSensitive, false)
	spec.Confirmation = ConfirmationPolicy{Mode: ConfirmationRequired, ControlApproval: true}
	return spec
}

func auxiliaryQuerySpec(id ID, openWorld bool) Spec {
	return Spec{
		ID: id, Kind: KindQuery, Audience: AudienceOperator, Authorization: AuthorizationOperator, Risk: RiskNone,
		Confirmation: ConfirmationPolicy{Mode: ConfirmationNone},
		Effects:      SemanticEffects{Key: string(id), ReadOnly: true, Idempotent: true, OpenWorld: openWorld},
	}
}

func auxiliaryCLIQuerySpec(id ID, openWorld bool, path string) Spec {
	spec := auxiliaryQuerySpec(id, openWorld)
	spec.CLI = CLIBinding{CanonicalPath: path}
	return spec
}

func auxiliaryStreamSpec(id ID) Spec {
	spec := auxiliaryQuerySpec(id, false)
	spec.Kind = KindStream
	return spec
}

func auxiliaryCLIStreamSpec(id ID, path string) Spec {
	spec := auxiliaryStreamSpec(id)
	spec.CLI = CLIBinding{CanonicalPath: path}
	return spec
}

func auxiliaryMutationSpec(id ID, risk MutationRisk, openWorld bool) Spec {
	return Spec{
		ID: id, Kind: KindMutation, Audience: AudienceOperator, Authorization: AuthorizationOperator, Risk: risk,
		Confirmation: ConfirmationPolicy{Mode: ConfirmationNone},
		Effects:      SemanticEffects{Key: string(id), Destructive: risk == RiskDestructive, OpenWorld: openWorld},
	}
}

func auxiliaryCLIMutationSpec(id ID, risk MutationRisk, openWorld bool, path string) Spec {
	spec := auxiliaryMutationSpec(id, risk, openWorld)
	spec.CLI = CLIBinding{CanonicalPath: path}
	return spec
}

func auxiliaryDestructiveSpec(id ID, openWorld bool) Spec {
	spec := auxiliaryMutationSpec(id, RiskDestructive, openWorld)
	spec.Confirmation.Mode = ConfirmationRecommended
	return spec
}

func auxiliaryCLIDestructiveSpec(id ID, openWorld bool, path string) Spec {
	spec := auxiliaryDestructiveSpec(id, openWorld)
	spec.CLI = CLIBinding{CanonicalPath: path}
	return spec
}

func idSet(ids ...ID) map[ID]bool {
	out := make(map[ID]bool, len(ids))
	for _, id := range ids {
		out[id] = true
	}
	return out
}
