package desktoptransport

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

type fakeSetupWorkflow struct {
	coreReady bool
	executed  []string
}

func (workflow *fakeSetupWorkflow) Inspect(context.Context) application.SetupInventory {
	core := application.SetupStep{
		ID: application.SetupStepCoreRuntime, Title: "CodeMCP runtime", Importance: application.SetupRequired,
		State: application.SetupNeedsAction, Actions: []application.SetupAction{application.SetupActionExecute, application.SetupActionVerify},
		Idempotent: true, Retryable: true,
	}
	if workflow.coreReady {
		core.State, core.Ready, core.Configured = application.SetupReady, true, true
		core.Actions = []application.SetupAction{application.SetupActionVerify}
		core.Retryable = false
	}
	optional := application.SetupStep{
		ID: application.SetupStepIntegrationCFTunnel, Title: "Cloudflare Quick Tunnel", Importance: application.SetupOptional,
		State: application.SetupUnconfigured, Actions: []application.SetupAction{application.SetupActionExecute, application.SetupActionVerify},
		Idempotent: true,
	}
	return application.SetupInventory{Platform: "linux", Arch: "amd64", Steps: []application.SetupStep{core, optional}}
}

func (workflow *fakeSetupWorkflow) Execute(ctx context.Context, stepID string) (application.SetupExecution, error) {
	workflow.executed = append(workflow.executed, stepID)
	if stepID != application.SetupStepCoreRuntime {
		verification, err := workflow.Verify(ctx, stepID)
		return application.SetupExecution{Step: verification.Step, Succeeded: err == nil}, err
	}
	workflow.coreReady = true
	step := workflow.Inspect(ctx).Steps[0]
	return application.SetupExecution{
		Step: step, Succeeded: true,
		Progress: []application.SetupProgress{{Sequence: 1, StepID: stepID, Phase: "verify", State: string(application.SetupReady), Terminal: true}},
	}, nil
}

func (workflow *fakeSetupWorkflow) Verify(ctx context.Context, stepID string) (application.SetupVerification, error) {
	for _, step := range workflow.Inspect(ctx).Steps {
		if step.ID == stepID {
			return application.SetupVerification{Step: step, Verified: step.Ready}, nil
		}
	}
	return application.SetupVerification{}, application.ErrUnknownSetupStep
}

func readySetupTarget(t *testing.T) RuntimeTarget {
	t.Helper()
	target, status, discovery := targetFixture(t)
	projectTargetReadiness(&target, status, true, nil, &discovery)
	return target
}

func TestSetupInventoryProjectsNativeWindowsWSLAndUnixTargets(t *testing.T) {
	workflow := &fakeSetupWorkflow{}
	cases := []struct {
		kind         TargetKind
		platform     string
		distribution string
		root         string
	}{
		{TargetNativeWindows, "windows", "", "C:/Users/Mew/.cm"},
		{TargetNativeUnix, "linux", "", "/home/mew/.cm"},
		{TargetWSL, "linux", "Ubuntu", "/home/mew/.cm"},
	}
	for _, test := range cases {
		id, err := TargetIDForLocation(test.kind, test.platform, test.distribution, test.root)
		if err != nil {
			t.Fatal(err)
		}
		target := RuntimeTarget{
			ID: id, Kind: test.kind, Platform: test.platform, Arch: "amd64", Distribution: test.distribution,
			ConfigRootID: string(id), State: TargetStopped,
		}
		result, err := inspectSetupForTarget(t.Context(), workflow, target)
		if err != nil {
			t.Fatal(err)
		}
		if result.TargetID != id || result.TargetKind != test.kind || result.Platform != test.platform || result.Distribution != test.distribution {
			t.Fatalf("projection=%#v", result)
		}
		if len(result.Steps) != 2 || result.Steps[1].State != application.SetupUnconfigured {
			t.Fatalf("steps=%#v", result.Steps)
		}
	}
}

func TestSetupExecutionFailsClosedOnTargetIdentityAndOwnership(t *testing.T) {
	workflow := &fakeSetupWorkflow{}
	target := readySetupTarget(t)
	wrong := desktopprotocol.TargetID("target_1111111111111111")
	if _, err := executeSetupForTarget(t.Context(), workflow, target, wrong, application.SetupStepCoreRuntime); application.ErrorCodeOf(err) != application.ErrorConflict {
		t.Fatalf("stale target error=%v", err)
	}
	if len(workflow.executed) != 0 {
		t.Fatal("stale target executed setup")
	}
	target.OwnershipConflict = true
	if _, err := executeSetupForTarget(t.Context(), workflow, target, target.ID, application.SetupStepCoreRuntime); application.ErrorCodeOf(err) != application.ErrorConflict {
		t.Fatalf("ownership conflict error=%v", err)
	}
	if len(workflow.executed) != 0 {
		t.Fatal("ownership conflict executed setup")
	}
}

func TestSetupReferenceClientDrivesRequiredStepAndInspectsOptionalIndependently(t *testing.T) {
	target := readySetupTarget(t)
	workflow := &fakeSetupWorkflow{}
	registry, err := desktopprotocol.NewRegistry(desktopprotocol.RegistryOptions{
		RuntimeID:      target.RuntimeID,
		RunID:          target.RunID,
		TargetID:       target.ID,
		RequestTimeout: time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer registry.Close()
	client, err := desktopprotocol.ConnectReferenceClient(t.Context(), registry, desktopprotocol.Hello{
		SupportedVersions: []int{desktopprotocol.Version},
		TargetID:          target.ID,
		Host: desktopprotocol.HostCapabilities{
			Engine: "reference", ProfileID: desktopprotocol.ProfileID(idgen.Must("profile", 8)), MaxSurfaces: 1,
			Surface: desktopprotocol.SurfaceCapabilities{Navigate: true},
		},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	server := &Server{
		setup:           workflow,
		targetInspector: func(context.Context) (RuntimeTarget, error) { return target, nil },
	}
	handler := func(ctx context.Context, request desktopprotocol.Envelope, _ *desktopprotocol.ReferenceClient) (desktopprotocol.Envelope, error) {
		return server.handleRequest(ctx, client.Binding(), request), nil
	}
	exchange := func(name string, input any, output any) {
		t.Helper()
		payload, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		response, err := client.Exchange(t.Context(), name, payload, handler)
		if err != nil {
			t.Fatal(err)
		}
		if response.Error != nil {
			t.Fatalf("%s protocol error=%#v", name, response.Error)
		}
		if err := json.Unmarshal(response.Payload, output); err != nil {
			t.Fatal(err)
		}
	}

	var initial SetupInventoryResponse
	exchange(SetupInspectRequest, SetupInspectInput{TargetID: target.ID}, &initial)
	if len(initial.Steps) != 2 || initial.Steps[0].Ready || initial.Steps[1].State != application.SetupUnconfigured {
		t.Fatalf("initial=%#v", initial)
	}

	var executed SetupExecutionResponse
	exchange(SetupExecuteRequest, SetupStepInput{TargetID: target.ID, StepID: application.SetupStepCoreRuntime}, &executed)
	if !executed.Execution.Succeeded || !executed.Execution.Step.Ready || len(executed.Execution.Progress) != 1 || !executed.Execution.Progress[0].Terminal {
		t.Fatalf("executed=%#v", executed)
	}

	var verified SetupVerificationResponse
	exchange(SetupVerifyRequest, SetupStepInput{TargetID: target.ID, StepID: application.SetupStepCoreRuntime}, &verified)
	if !verified.Verification.Verified {
		t.Fatalf("verification=%#v", verified)
	}

	var resumed SetupInventoryResponse
	exchange(SetupInspectRequest, SetupInspectInput{TargetID: target.ID}, &resumed)
	if !resumed.Steps[0].Ready || resumed.Steps[1].State != application.SetupUnconfigured {
		t.Fatalf("resumed=%#v", resumed)
	}
	if len(workflow.executed) != 1 {
		t.Fatalf("executed=%#v", workflow.executed)
	}
}

func TestSetupServerRejectsStaleRuntimeBindingBeforeWorkflow(t *testing.T) {
	target := readySetupTarget(t)
	workflow := &fakeSetupWorkflow{}
	server := &Server{
		setup: workflow,
		targetInspector: func(context.Context) (RuntimeTarget, error) {
			stale := target
			stale.RunID = desktopprotocol.RunID("run_1111111111111111")
			return stale, nil
		},
	}
	binding := desktopprotocol.SessionBinding{
		Version: desktopprotocol.Version, RuntimeID: target.RuntimeID, RunID: target.RunID, TargetID: target.ID,
		SessionID: desktopprotocol.SessionID("dsk_1111111111111111"),
	}
	payload, _ := json.Marshal(SetupInspectInput{TargetID: target.ID})
	request := desktopprotocol.Envelope{Name: SetupInspectRequest, Payload: payload}
	if _, err := server.handleSetupRequest(t.Context(), binding, request); application.ErrorCodeOf(err) != application.ErrorConflict {
		t.Fatalf("error=%v", err)
	}
}
