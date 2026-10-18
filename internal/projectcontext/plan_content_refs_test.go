package projectcontext

import (
	"strings"
	"testing"

	plan "go.mewis.me/codemcp/internal/plan"
)

func TestSelectedTaskResolvesContentReference(t *testing.T) {
	data := plan.V2PlanData{
		Tree: plan.PlanTree{ContentRef: "plan-intent", Phases: []plan.TreePhase{{
			ID: "1", Title: "Authorization", ContentRef: "capability-owner",
			Tasks: []plan.TreeTask{{
				ID: "1.1", Title: "Validate ownership", ContentRef: "work-owner",
				Status: plan.TaskPending,
			}},
		}}},
		DetailSections: []plan.V2DetailSection{{
			Ref: "work-owner", Heading: "Validate ownership",
			Content: "## Validate ownership {#work-owner}\n\nOnly authorized actors can mutate state.",
		}},
	}
	task, err := projectSelectedTask(data, "sha256:owner", "1.1")
	if err != nil {
		t.Fatal(err)
	}
	if !task.Available || task.Task.ContentRef != "work-owner" ||
		!strings.Contains(task.Content, "Only authorized actors") {
		t.Fatalf("semantic task detail not available: %#v", task)
	}
	selected := projectSelectedTree(data, "sha256:owner")
	if selected.ContentRef != "plan-intent" || selected.Phases[0].ContentRef != "capability-owner" {
		t.Fatalf("semantic plan and phase references lost: %#v", selected)
	}
}
