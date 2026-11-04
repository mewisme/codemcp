package projectcontext

import (
	"strings"
	"testing"

	plan "go.mewis.me/codemcp/internal/plan"
)

func TestSelectedTaskResolvesStableIDDetail(t *testing.T) {
	data := plan.V2PlanData{
		Tree: plan.PlanTree{Phases: []plan.TreePhase{{
			ID: "1", Title: "Authorization",
			Tasks: []plan.TreeTask{{
				ID: "1.1", Title: "Validate ownership",
				Status: plan.TaskPending,
			}},
		}}},
		DetailSections: []plan.V2DetailSection{{
			Ref: plan.TaskDetailKey("1.1"), Heading: "Task 1.1: Validate ownership",
			Content: "### Task 1.1: Validate ownership\n\nOnly authorized actors can mutate state.",
		}},
	}
	task, err := projectSelectedTask(data, "sha256:owner", "1.1")
	if err != nil {
		t.Fatal(err)
	}
	if !task.Available || task.Task.ID != "1.1" ||
		!strings.Contains(task.Content, "Only authorized actors") {
		t.Fatalf("semantic task detail not available: %#v", task)
	}
	selected := projectSelectedTree(data, "sha256:owner")
	if selected.Phases[0].ID != "1" || selected.Phases[0].Title != "Authorization" {
		t.Fatalf("canonical plan and phase identity lost: %#v", selected)
	}
}
