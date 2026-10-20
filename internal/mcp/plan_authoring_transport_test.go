package mcp

import (
	"context"
	"encoding/json"
	"io"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"go.mewis.me/codemcp/internal/tools"
)

func TestCanonicalPlanToolSchemasPreserveVersionedAuthoringAndMigrationGates(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := tools.NewRuntime()
	checks := map[string][]string{
		tools.CreatePlanToolName:        {"schema_version", "plan_tree", "details", "plan_content", "implementation_order", "expected_content_id"},
		tools.MigratePlanToolName:       {"expected_content_id", "preview_content_id", "acknowledge_migration", "dry_run"},
		tools.UpdatePlanTasksToolName:   {"phase_id", "expected_content_id", "tasks"},
		tools.SetPlanSchedulingToolName: {"expected_content_id", "patch"},
		tools.SetPlanExecutionToolName:  {"expected_content_id", "mode"},
	}
	for name, keys := range checks {
		t.Run(name, func(t *testing.T) {
			schema, ok := runtime.Registry.Schema(name)
			if !ok {
				t.Fatalf("missing %s", name)
			}
			var input map[string]any
			if err := json.Unmarshal(schema.InputSchema, &input); err != nil {
				t.Fatal(err)
			}
			if input["additionalProperties"] != false {
				t.Fatalf("%s accepts unknown input fields", name)
			}
			fields := input["properties"].(map[string]any)
			for _, key := range keys {
				if _, exists := fields[key]; !exists {
					t.Errorf("%s lacks %s", name, key)
				}
			}
			for _, profile := range []Profile{BaseProfile(), OpenAIProfile()} {
				bound, err := ProjectSDKTool(profile, DescribeTool(schema), ToolProjectionOptions{BoundWorkspace: true})
				if err != nil {
					t.Fatal(err)
				}
				boundInput := bound.InputSchema.(map[string]any)
				properties := boundInput["properties"].(map[string]any)
				if _, found := properties["workspace_id"]; found {
					t.Errorf("%s still exposes workspace_id under bound workspace", name)
				}
				for _, key := range keys {
					if _, exists := properties[key]; !exists {
						t.Errorf("%s lost %s in bound schema", name, key)
					}
				}
			}
		})
	}
}

func TestCreatePlanProfileAndBoundWorkspaceProjectionStayCanonical(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := tools.NewRuntime()
	schema, ok := runtime.Registry.Schema(tools.CreatePlanToolName)
	if !ok {
		t.Fatal("create_plan schema missing")
	}
	descriptor := DescribeTool(schema)
	base, err := ProjectSDKTool(BaseProfile(), descriptor, ToolProjectionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	openai, err := ProjectSDKTool(OpenAIProfile(), descriptor, ToolProjectionOptions{})
	if err != nil {
		t.Fatal(err)
	}
	assertSDKToolCanonicalContract(t, base, openai)

	baseBound, err := ProjectSDKTool(BaseProfile(), descriptor, ToolProjectionOptions{BoundWorkspace: true})
	if err != nil {
		t.Fatal(err)
	}
	openAIBound, err := ProjectSDKTool(OpenAIProfile(), descriptor, ToolProjectionOptions{BoundWorkspace: true})
	if err != nil {
		t.Fatal(err)
	}
	assertSDKToolCanonicalContract(t, baseBound, openAIBound)
	if base.Annotations == nil || baseBound.Annotations == nil || !reflect.DeepEqual(base.Annotations, baseBound.Annotations) {
		t.Fatalf("create_plan security annotations changed when workspace was bound: unbound=%#v bound=%#v", base.Annotations, baseBound.Annotations)
	}
	for label, bound := range map[string]*sdkmcp.Tool{"base": baseBound, "openai": openAIBound} {
		boundInput, ok := bound.InputSchema.(map[string]any)
		if !ok {
			t.Fatalf("%s bound create_plan schema type=%T", label, bound.InputSchema)
		}
		properties, _ := boundInput["properties"].(map[string]any)
		if _, exists := properties["workspace_id"]; exists {
			t.Fatalf("%s bound create_plan still exposes workspace_id: %#v", label, boundInput)
		}
		if required, ok := boundInput["required"].([]any); ok {
			for _, item := range required {
				if item == "workspace_id" {
					t.Fatalf("%s bound create_plan still requires workspace_id: %#v", label, boundInput)
				}
			}
		}
	}
}

func TestPlanAuthoringAndMigrationContractsEquivalentAcrossHTTPAndStdio(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	runtime := tools.NewRuntime()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	httpHandler, err := NewSDKHTTPHandler(runtime, "", false)
	if err != nil {
		t.Fatal(err)
	}
	httpServer := httptest.NewServer(httpHandler)
	defer httpServer.Close()
	httpClient := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "plan-http-contract-test", Version: "1.0.0"}, nil)
	httpSession, err := httpClient.Connect(ctx, &sdkmcp.StreamableClientTransport{Endpoint: httpServer.URL + "/mcp", DisableStandaloneSSE: true}, nil)
	if err != nil {
		t.Fatal(err)
	}
	httpTools, err := httpSession.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := httpSession.Close(); err != nil {
		t.Fatal(err)
	}

	clientToServerReader, clientToServerWriter := io.Pipe()
	serverToClientReader, serverToClientWriter := io.Pipe()
	stdioServer, err := NewStdioRuntime(runtime, clientToServerReader, serverToClientWriter)
	if err != nil {
		t.Fatal(err)
	}
	stdioDone := make(chan error, 1)
	go func() { stdioDone <- stdioServer.Run(ctx) }()
	stdioClient := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "plan-stdio-contract-test", Version: "1.0.0"}, nil)
	stdioSession, err := stdioClient.Connect(ctx, &sdkmcp.IOTransport{Reader: serverToClientReader, Writer: clientToServerWriter}, nil)
	if err != nil {
		t.Fatal(err)
	}
	stdioTools, err := stdioSession.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := stdioSession.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-stdioDone:
		if err != nil && err != context.Canceled {
			t.Fatalf("stdio server: %v", err)
		}
	case <-time.After(time.Second):
		cancel()
	}

	for _, name := range []string{
		tools.CreatePlanToolName,
		tools.MigratePlanToolName,
		tools.UpdatePlanTasksToolName,
		tools.SetPlanSchedulingToolName,
		tools.SetPlanExecutionToolName,
		tools.PreviewPlanQueueToolName,
	} {
		t.Run(name, func(t *testing.T) {
			schema, ok := runtime.Registry.Schema(name)
			if !ok {
				t.Fatalf("canonical plan tool %q missing", name)
			}
			expected, err := ProjectSDKTool(BaseProfile(), DescribeTool(schema), ToolProjectionOptions{})
			if err != nil {
				t.Fatal(err)
			}
			httpTool := findSDKTool(t, httpTools.Tools, name)
			stdioTool := findSDKTool(t, stdioTools.Tools, name)
			assertSDKToolCanonicalContract(t, expected, httpTool)
			assertSDKToolCanonicalContract(t, expected, stdioTool)
			assertSDKToolCanonicalContract(t, httpTool, stdioTool)
		})
	}
}
