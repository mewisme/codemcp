package commandcatalog

// Coverage is a metadata classification report, not a claim that any CLI
// command can be executed without application authorization or validation.
// Structural coverage and proven semantic coverage use distinct denominators.
type Coverage struct {
	PublicPaths       int `json:"public_paths"`
	ClassifiedPaths   int `json:"classified_paths"`
	RunnablePaths     int `json:"runnable_paths"`
	OpaqueArgsPaths   int `json:"opaque_args_paths"`
	StaticArityPaths  int `json:"static_arity_paths"`
	UnknownArityPaths int `json:"unknown_arity_paths"`
	RuntimeArityPaths int `json:"runtime_arity_paths"`
	WithConstraints   int `json:"with_constraints"`
	RuntimeOrUnknown  int `json:"runtime_or_unknown_paths"`
	FullyStaticPaths  int `json:"fully_static_paths"`
}

// CoverageOf reports actual coverage of a (verified) manifest, with no
// inference from counts of paths, completion providers, or help text.
func CoverageOf(m Manifest) Coverage {
	var report Coverage
	for _, c := range m.Commands {
		if c.Visibility != Public {
			continue
		}
		report.PublicPaths++
		switch c.Classification {
		case Namespace, Operation, Presentation:
			report.ClassifiedPaths++
		}
		if !c.Runnable {
			continue
		}
		report.RunnablePaths++
		if c.HasOpaqueValidator {
			report.OpaqueArgsPaths++
		}
		switch c.Arity.Validation.State {
		case ValidationStatic:
			report.StaticArityPaths++
		case ValidationRuntime:
			report.RuntimeArityPaths++
		default:
			report.UnknownArityPaths++
		}
		if len(c.Constraints) > 0 {
			report.WithConstraints++
		}
		unresolved := c.Validation.State != ValidationStatic || c.Arity.Validation.State != ValidationStatic
		for _, flag := range c.Flags {
			if flag.ValueValidation.State != ValidationStatic {
				unresolved = true
			}
		}
		for _, constraint := range c.Constraints {
			if constraint.Validation.State != ValidationStatic {
				unresolved = true
			}
		}
		if unresolved {
			report.RuntimeOrUnknown++
		} else {
			report.FullyStaticPaths++
		}
	}
	return report
}
