package worker

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

type workerOperationPayload struct {
	Request workerOperationRequest `json:"request"`
	Grants  []SignedWorkerGrant    `json:"grants"`
}

type workerOperationRequest struct {
	WorkerSID     string `json:"worker_sid,omitempty"`
	WorkspaceID   string `json:"workspace_id"`
	AttemptID     string `json:"attempt_id"`
	WorkspaceRoot string `json:"workspace_root"`
	Root          string `json:"root"`
	WorkerUID     uint32 `json:"worker_uid"`
	WorkerGID     uint32 `json:"worker_gid"`
}

func NewWorkerOperationHandler(service *Service) credentialbroker.WorkerOperationHandler {
	return func(ctx context.Context, operation string, payload []byte) error {
		if service == nil || ctx == nil || ctx.Err() != nil || len(payload) == 0 || len(payload) > credentialbroker.MaxWorkerFrameBytes-256 {
			return ErrGrant
		}
		if err := validateWorkerPayloadJSON(payload); err != nil {
			return ErrGrant
		}
		decoder := json.NewDecoder(bytes.NewReader(payload))
		decoder.DisallowUnknownFields()
		var input workerOperationPayload
		if decoder.Decode(&input) != nil || decoder.Decode(new(any)) != io.EOF {
			return ErrGrant
		}
		op := Operation(operation)
		grantCount := 1
		if op == OperationProvision {
			grantCount = 2
		}
		if len(input.Grants) != grantCount {
			return ErrGrant
		}
		req := Request{
			WorkerSID:   input.Request.WorkerSID,
			WorkspaceID: input.Request.WorkspaceID, AttemptID: input.Request.AttemptID,
			WorkspaceRoot: input.Request.WorkspaceRoot, Root: input.Request.Root,
			WorkerUID: input.Request.WorkerUID, WorkerGID: input.Request.WorkerGID,
		}
		for _, grant := range input.Grants {
			ctx = WithSignedWorkerGrant(ctx, grant)
		}
		switch op {
		case OperationProvision:
			return service.ProvisionWorkerResources(ctx, req)
		case OperationVerify:
			return service.VerifyWorkerResources(ctx, req)
		case OperationRelease:
			return service.ReleaseWorkerResources(ctx, req)
		default:
			return ErrGrant
		}
	}
}

func validateWorkerPayloadJSON(payload []byte) error {
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.UseNumber()
	if err := validateWorkerJSONValue(decoder, 0); err != nil {
		return err
	}
	if _, err := decoder.Token(); err != io.EOF {
		return credentialbroker.ErrProtocol
	}
	return nil
}

func validateWorkerJSONValue(decoder *json.Decoder, depth int) error {
	if depth > 64 {
		return credentialbroker.ErrProtocol
	}
	token, err := decoder.Token()
	if err != nil {
		return err
	}
	delim, ok := token.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		seen := make(map[string]struct{})
		for decoder.More() {
			key, err := decoder.Token()
			if err != nil {
				return err
			}
			name, ok := key.(string)
			if !ok {
				return credentialbroker.ErrProtocol
			}
			normalized := strings.ToLower(name)
			if _, exists := seen[normalized]; exists {
				return credentialbroker.ErrProtocol
			}
			seen[normalized] = struct{}{}
			if err := validateWorkerJSONValue(decoder, depth+1); err != nil {
				return err
			}
		}
		_, err := decoder.Token()
		return err
	case '[':
		for decoder.More() {
			if err := validateWorkerJSONValue(decoder, depth+1); err != nil {
				return err
			}
		}
		_, err := decoder.Token()
		return err
	default:
		return credentialbroker.ErrProtocol
	}
}
