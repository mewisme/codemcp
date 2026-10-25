package capability

import "testing"

func TestActivityCancelOperatorOnlySensitiveMutation(t *testing.T) {
	spec, ok := Lookup(ActivityCancel)
	if !ok {
		t.Fatal("missing activity.cancel capability")
	}
	if spec.Kind != KindMutation || spec.Audience != AudienceOperator || spec.Authorization != AuthorizationOperator ||
		spec.Risk != RiskSensitive || spec.Confirmation.Mode != ConfirmationRequired || !spec.Confirmation.ControlApproval ||
		spec.Effects.ReadOnly || spec.Effects.Key != string(ActivityCancel) {
		t.Fatalf("unsafe cancellation spec: %+v", spec)
	}
	owner, ok := MutationOwnershipFor(ActivityCancel)
	if !ok || owner.SideEffectOwner != MutationOwnerToolCalls {
		t.Fatalf("missing runtime tool-call owner: %+v", owner)
	}
	contract, ok := spec.Surface(SurfaceDesktop)
	if !ok || contract.State == SurfaceExempt {
		t.Fatalf("Desktop cannot invoke activity.cancel: %+v", contract)
	}
	for _, surface := range []Surface{SurfaceCLI, SurfaceTelegram, SurfaceTUI} {
		contract, ok := spec.Surface(surface)
		if !ok || contract.State != SurfaceExempt {
			t.Fatalf("unexpected %s cancellation exposure: %+v", surface, contract)
		}
	}
}
