//go:build darwin

package macipc

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strconv"

	"golang.org/x/sys/unix"

	"go.mewis.me/codemcp/internal/credentialbroker"
)

func ReadBrokerPolicy() (BrokerPolicy, string, error) {
	var none BrokerPolicy
	p, err := pinPath(BrokerPolicyPath, 0, 0, 0644, unix.S_IFREG, 0, 0755)
	if err != nil {
		return none, "", ErrPolicy
	}
	defer p.Close()
	data, err := openPinnedRegular(p, BrokerPolicyMaxBytes)
	if err != nil {
		return none, "", ErrPolicy
	}
	policy, err := DecodeBrokerPolicy(data)
	return policy, BrokerPolicyDigest(data), err
}

func readHelperPolicyDigest() (Config, string, error) {
	p, err := pinPath(InstalledPolicyPath, 0, 0, 0644, unix.S_IFREG, 0, 0755)
	if err != nil {
		return Config{}, "", ErrPolicy
	}
	defer p.Close()
	data, err := openPinnedRegular(p, MaxFrameBytes)
	if err != nil {
		return Config{}, "", ErrPolicy
	}
	cfg, err := decodeInstalledPolicy(data)
	return cfg, BrokerPolicyDigest(data), err
}

func ReadHelperPolicy() (Config, string, error) { return readHelperPolicyDigest() }

func verifyBrokerProcess(ctx context.Context, p BrokerPolicy) error {
	if ctx == nil || ctx.Err() != nil || p.Validate() != nil || os.Getuid() != int(p.BrokerUID) || os.Geteuid() != int(p.BrokerUID) ||
		os.Getgid() != int(p.BrokerGID) || os.Getegid() != int(p.BrokerGID) {
		return ErrIdentity
	}
	account, err := user.Lookup(BrokerAccountName)
	if err != nil || account.Uid != strconv.FormatUint(uint64(p.BrokerUID), 10) || account.Gid != strconv.FormatUint(uint64(p.BrokerGID), 10) {
		return ErrIdentity
	}
	groups, err := os.Getgroups()
	if err != nil {
		return ErrIdentity
	}
	for _, gid := range groups {
		if gid != int(p.BrokerGID) {
			return ErrIdentity
		}
	}
	executable, err := os.Executable()
	if err != nil || executable != BrokerExecutablePath {
		return ErrIdentity
	}
	plist, err := pinPath(BrokerPlistPath, 0, 0, 0644, unix.S_IFREG, 0, 0755)
	if err != nil {
		return ErrPolicy
	}
	defer plist.Close()
	data, err := openPinnedRegular(plist, 32768)
	if err != nil || !plistIdentityPolicy(data, BrokerLaunchdLabel, BrokerExecutablePath, BrokerAccountName, BrokerAccountName,
		[]string{BrokerExecutablePath, "--service-policy=" + BrokerPolicyPath}) {
		return ErrPolicy
	}
	binary, err := pinPath(BrokerExecutablePath, 0, 0, 0755, unix.S_IFREG, 0, 0755)
	if err != nil {
		return ErrPolicy
	}
	defer binary.Close()
	image, err := openPinnedRegular(binary, 128<<20)
	if err != nil {
		return ErrPolicy
	}
	sum := sha256.Sum256(image)
	if hex.EncodeToString(sum[:]) != p.BrokerImageSHA256 {
		return ErrPolicy
	}
	pid, err := launchdProcess(ctx, BrokerLaunchdLabel)
	if err != nil || pid != os.Getpid() {
		return ErrPolicy
	}
	helper, digest, err := readHelperPolicyDigest()
	if err != nil || digest != p.HelperPolicySHA256 || !BrokerPolicyMatchesHelper(p, helper) {
		return ErrPolicy
	}
	for _, path := range []string{helper.SocketPath, helper.HelperKeyPath, helper.ReplayDir, helper.ControllerKeyPath} {
		if overlapsPath(p.NonceDir, path) || overlapsPath(p.AuthKeyPath, path) || overlapsPath(filepath.Dir(p.SocketPath), path) {
			return ErrPolicy
		}
	}
	return nil
}

func ServeBrokerPolicy(ctx context.Context, path string) error {
	if ctx == nil || ctx.Err() != nil || path != BrokerPolicyPath {
		return ErrPolicy
	}
	policy, _, err := ReadBrokerPolicy()
	if err != nil {
		return err
	}
	if err := verifyBrokerProcess(ctx, policy); err != nil {
		return err
	}
	if policy.Worker != nil {
		return serveBrokerWorkers(ctx, policy)
	}
	key, err := credentialbroker.ReadProtectedOperationKey(policy.AuthKeyPath, int(policy.BrokerUID))
	if err != nil {
		return err
	}
	defer clear(key)
	store, err := credentialbroker.NewDurableOperationNonceStore(policy.NonceDir, int(policy.BrokerUID))
	if err != nil {
		return err
	}
	return credentialbroker.ServeScopedOperations(ctx, policy.Endpoint(), credentialbroker.OperationAuthority{
		Identity: credentialbroker.OperationIdentity{Controller: fmt.Sprintf("uid:%d", policy.ControllerUID), Broker: fmt.Sprintf("uid:%d", policy.BrokerUID)},
		Scope:    policy.Scope, Key: key, AuthorizedOperations: map[string]bool{credentialbroker.OperationInspectScope: true},
	}, store)
}
