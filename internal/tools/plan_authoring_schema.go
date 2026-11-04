package tools

import "encoding/json"

// The plan tree is the sole progress and ordering authority. Titles and stable
// IDs live in YAML; detailed prose lives in ID-scoped Markdown sections.
func canonicalPlanAuthoringSchema() json.RawMessage {
	return json.RawMessage(`{
		"type": "object",
		"additionalProperties": false,
		"properties": {
			"workspace_id": {"type":"string"},
			"mode": {"type":"string","enum":["create","update"]},
			"name": {"type":"string","minLength":1,"maxLength":64,"pattern":"^[a-z0-9][a-z0-9-]{0,63}$"},
			"schema_version": {"type":"integer","const":2,"default":2},
			"details": {"type":"string","minLength":1,"maxLength":524288},
			"plan_tree": {
				"type":"object","additionalProperties":false,
				"properties": {
					"name":{"type":"string"},
					"title":{"type":"string","minLength":1},
					"worktree":{"type":"string"},
					"execution":{"type":"object","additionalProperties":false,"properties":{
						"mode":{"type":"string","enum":["phase_by_phase","until_timeout"]}
					}},
					"scheduling":{"type":"object","additionalProperties":false,"properties":{
						"priority":{"type":"string","enum":["p0","p1","p2","p3"]},
						"priority_reason":{"type":"string","maxLength":240},
						"availability":{"type":"string","enum":["enabled","on_hold"]},
						"hold_reason":{"type":"string","maxLength":240},
						"depends_on":{"type":"array","maxItems":32,"uniqueItems":true,"items":{
							"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$"
						}},
						"preemption":{"type":"string","enum":["after_phase","manual_only"]}
					}},
					"phases":{"type":"array","minItems":1,"maxItems":128,"items":{
						"type":"object","additionalProperties":false,
						"properties":{
							"id":{"type":"string","minLength":1,"maxLength":16},
							"title":{"type":"string","minLength":1},
							"tasks":{"type":"array","minItems":1,"maxItems":512,"items":{
								"type":"object","additionalProperties":false,
								"properties":{
									"id":{"type":"string"},
									"title":{"type":"string","minLength":1},
									"status":{"type":"string","enum":["pending","in_progress","blocked","completed"]},
									"blocked_reason":{"type":"string"},
									"evidence":{"type":"string","maxLength":2048}
								},
								"required":["id","title"]
							}},
							"acceptance":{"type":"array","maxItems":256,"items":{
								"type":"object","additionalProperties":false,
								"properties":{
									"id":{"type":"string"},
									"title":{"type":"string","minLength":1},
									"status":{"type":"string","enum":["pending","in_progress","blocked","completed"]},
									"blocked_reason":{"type":"string"}
								},
								"required":["id","title"]
							}}
						},
						"required":["id","title","tasks"]
					}},
					"acceptance":{"type":"array","minItems":1,"maxItems":256,"items":{
						"type":"object","additionalProperties":false,
						"properties":{
							"id":{"type":"string"},
							"title":{"type":"string","minLength":1},
							"status":{"type":"string","enum":["pending","in_progress","blocked","completed"]},
							"blocked_reason":{"type":"string"}
						},
						"required":["id","title"]
					}}
				},
				"required":["title","phases","acceptance"]
			},
			"expected_content_id":{"type":"string","pattern":"^sha256:[0-9a-f]{64}$"},
			"dry_run":{"type":"boolean","default":false}
		},
		"required":["mode","name","plan_tree","details"]
	}`)
}
