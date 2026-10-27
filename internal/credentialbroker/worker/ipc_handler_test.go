package worker

import (
	"testing"
)

func TestWorkerPayloadRejectsCaseFoldedDuplicateKeys(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, payload := range []string{
		`{"request":{},"REQUEST":{},"grants":[]}`,
		`{"request":{"worker_uid":1001,"WORKER_UID":1002},"grants":[]}`,
		`{"request":{},"grants":[{"scope":{"operation":"worker.verify","OPERATION":"worker.release"}}]}`,
	} {
		if err := validateWorkerPayloadJSON([]byte(payload)); err == nil {
			t.Fatalf("accepted ambiguous worker operation payload: %s", payload)
		}
	}
	if err := validateWorkerPayloadJSON([]byte(`{"request":{"worker_uid":1001},"grants":[]}`)); err != nil {
		t.Fatalf("rejected unambiguous worker operation payload: %v", err)
	}
}
