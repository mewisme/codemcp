package tools

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
)

func TestConcurrentAgentReadWriteToolStress(t *testing.T) {
	server, workspaceID, _ := newToolTestRuntime(t)
	const agents = 24
	const turns = 5
	start := make(chan struct{})
	failures := make(chan error, agents)
	var workers sync.WaitGroup
	for agent := 0; agent < agents; agent++ {
		workers.Add(1)
		go func(agent int) {
			defer workers.Done()
			<-start
			ctx := WithTrustedControllerID(context.Background(), fmt.Sprintf("openai:concurrency-agent-%d", agent))
			path := fmt.Sprintf("agent-%d.txt", agent)
			revision := "absent"
			for turn := 0; turn < turns; turn++ {
				next := fmt.Sprintf("agent %d turn %d", agent, turn)
				write, err := server.Call(ctx, "write_file", map[string]any{
					"workspace_id": workspaceID, "path": path,
					"content": next, "expected_revision": revision,
				})
				if err != nil || write.IsError {
					failures <- fmt.Errorf("%s turn %d write: %v %#v", path, turn, err, write)
					return
				}
				read, err := server.Call(ctx, "read_text_file", map[string]any{
					"workspace_id": workspaceID, "path": path,
				})
				if err != nil || read.IsError {
					failures <- fmt.Errorf("%s turn %d read: %v %#v", path, turn, err, read)
					return
				}
				item, ok := read.StructuredContent.(ReadTextFileResult)
				if !ok || item.Content != next || !strings.HasPrefix(item.Revision, "sha256:") {
					failures <- fmt.Errorf("%s turn %d corrupt revision or contents: %#v", path, turn, read.StructuredContent)
					return
				}
				revision = item.Revision
			}
		}(agent)
	}
	close(start)
	workers.Wait()
	close(failures)
	for err := range failures {
		t.Error(err)
	}
}
