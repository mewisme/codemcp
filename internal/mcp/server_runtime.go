package mcp

import (
	"context"
	"errors"

	"go.mewis.me/codemcp/internal/tools"
	"go.mewis.me/codemcp/internal/upstream"
)

type Runtime struct {
	Tools            *tools.Runtime
	Features         *FeatureExecutor
	Profile          Profile
	AuthRequirements []AuthRequirement
}

func NewRuntime() *Runtime {
	return NewRuntimeWithTools(tools.NewRuntime())
}

func NewRuntimeWithTools(toolRuntime *tools.Runtime) *Runtime {
	return NewRuntimeWithProfile(toolRuntime, BaseProfile())
}

func NewRuntimeWithProfile(toolRuntime *tools.Runtime, profile Profile) *Runtime {
	if toolRuntime == nil {
		toolRuntime = tools.NewRuntime()
	}
	if profile == nil {
		profile = BaseProfile()
	}
	features := FeatureRegistryForRuntime(toolRuntime)
	executor := NewFeatureExecutor(features, toolRuntime, "", "http")
	executor.Profile = profile
	return &Runtime{
		Tools:    toolRuntime,
		Features: executor,
		Profile:  profile,
	}
}

func (r *Runtime) SetAuthRequirements(requirements ...AuthRequirement) {
	if r == nil {
		return
	}
	r.AuthRequirements = cloneAuthRequirements(requirements)
}

func (r *Runtime) Handle(ctx context.Context, method string, params map[string]any) (any, error) {
	switch method {
	case "server/discover":
		var features *FeatureRegistry
		if r.Features != nil {
			features = r.Features.Registry
		}
		return BuildDiscoverResultWithFeatures(r.Profile, features), nil
	case "tools/list":
		descriptors := DescribeProtocol(EffectiveToolSchemas(r.Profile, r.Tools.List()), r.AuthRequirements...).Tools
		projected, err := ProjectTools(r.Profile, descriptors, ToolProjectionOptions{})
		if err != nil {
			return nil, err
		}
		return cacheableCompleteResult(map[string]any{"tools": projected}), nil
	case "tools/call":
		name, _ := params["name"].(string)
		effectiveSchemas := EffectiveToolSchemas(r.Profile, r.Tools.List())
		visible := false
		for _, schema := range effectiveSchemas {
			if schema.Name == name {
				visible = true
				break
			}
		}
		if !visible {
			return nil, ProtocolError(tools.ErrToolNotFound)
		}
		args, _ := params["arguments"].(map[string]any)
		meta, _ := params["_meta"].(map[string]any)
		ctx = withProfileRequestMetadata(ctx, r.Profile, meta)
		requestContext := RequestContextFromContext(ctx)
		if requestContext.ProtocolVersion == "" {
			if parsed, err := requestContextFromParams(params); err == nil {
				requestContext = parsed
				ctx = WithRequestContext(ctx, parsed)
			}
		}
		ctx = WithRequestBackgroundCapabilities(ctx, r.Profile, requestContext)
		ctx = tools.WithEffectiveToolSnapshot(ctx, ToolProfileName(r.Profile), effectiveSchemas)
		ctx = tools.WithInputRound(ctx, requestContext.RequestState, requestContext.InputResponses)
		if tools.CallSource(ctx) == "" {
			ctx = tools.WithCallSource(ctx, "http")
		}
		ctx = tools.WithCallDetails(ctx, "tools/call", params)
		ctx = upstream.WithRequestMeta(ctx, meta)
		if requestContext.Modern() {
			profile := r.Profile
			if tools.CallSource(ctx) == "cloudflare" && (profile == nil || profile.ID() == BaseProfileID) {
				profile = OpenAIProfile()
			}
			ctx = WithIngressIdentity(ctx, profile, meta, IngressIdentityOptions{
				TrustProfileController: true,
			})
		}
		result, err := r.Tools.Call(ctx, name, args)
		if errors.Is(err, tools.ErrToolNotFound) {
			return nil, ProtocolError(err)
		}
		return result, err
	case CompletionCompleteMethod:
		if r.Features == nil {
			return nil, NewError(ErrInternal, "completion runtime is unavailable")
		}
		request, err := completionRequestFromParams(params)
		if err != nil {
			return nil, err
		}
		result, err := r.Features.Complete(ctx, request)
		if err != nil {
			return nil, err
		}
		return completionResultMap(result), nil
	default:
		if r.Features != nil && r.Features.SupportsMethod(method) {
			return r.Features.Invoke(ctx, method, params)
		}
		return nil, NewError(ErrMethodNotFound, "method not found")
	}
}

func (r *Runtime) SupportsMethod(method string) bool {
	if IsSupportedMethod(method) {
		return true
	}
	return r != nil && r.Features != nil && r.Features.SupportsMethod(method)
}
