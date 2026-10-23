//go:build !linux

package provision

func ValidateStorage(Config) error {
	return ErrUnsupported
}

func LoadBrokerKey(Config) ([32]byte, error) {
	return [32]byte{}, ErrUnsupported
}
