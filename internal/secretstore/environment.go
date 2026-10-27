package secretstore

import (
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
)

const EnvironmentPrefix = "CM_SECRET_"

var secretEnvironmentName = regexp.MustCompile(`^CM_SECRET_[A-Za-z0-9_]+$`)

func ValidEnvironmentName(name string) bool {
	return secretEnvironmentName.MatchString(name)
}

func (s *Store) GetOrImportEnvironment(account, name string, validate func(string) error) (string, error) {
	if name != "" && !ValidEnvironmentName(name) {
		return "", fmt.Errorf("secret environment variable must start with %s and contain only letters, digits and underscores", EnvironmentPrefix)
	}
	stored, err := s.Get(account)
	if err == nil {
		return stored, nil
	}
	if !errors.Is(err, ErrNotFound) {
		return "", err
	}
	if name == "" {
		return "", fmt.Errorf("secret %s is not configured in SecretStore; configure the secret directly or supply a %s import environment variable", account, EnvironmentPrefix)
	}
	value := strings.TrimSpace(os.Getenv(name))
	if value == "" {
		return "", fmt.Errorf("secret %s is not configured in SecretStore and environment variable %s is unset", account, name)
	}
	if validate != nil {
		if err := validate(value); err != nil {
			return "", fmt.Errorf("secret environment variable %s failed validation", name)
		}
	}
	if err := s.Put(account, value); err != nil {
		return "", fmt.Errorf("import secret environment variable %s: %w", name, err)
	}
	return value, nil
}
