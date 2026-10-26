package winprovision

func isNativeBackend(backend Backend) bool {
	switch backend.(type) {
	case Native:
		return true
	case *Native:
		return true
	}
	return false
}

func isNativeAdmission(cfg Config) bool {
	switch v := cfg.Operator.(type) {
	case NativeOperator:
	case *NativeOperator:
		if v == nil {
			return false
		}
	default:
		return false
	}
	switch v := cfg.Approvals.(type) {
	case NativeProvenance:
	case *NativeProvenance:
		if v == nil {
			return false
		}
	default:
		return false
	}
	switch v := cfg.Journal.(type) {
	case NativeProvenance:
	case *NativeProvenance:
		if v == nil {
			return false
		}
	default:
		return false
	}
	return true
}
