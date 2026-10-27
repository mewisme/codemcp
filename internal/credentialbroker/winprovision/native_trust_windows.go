//go:build windows

package winprovision

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"

	"go.mewis.me/codemcp/internal/credentialbroker/windowsipc"
)

const controllerImage = `C:\Program Files\CodeMCP\installer.exe`

var pinnedApprovalKeyHex string

type nativeManifest struct {
	ControllerSHA256   string `json:"controller_sha256"`
	BrokerSHA256       string `json:"broker_sha256"`
	WorkerSHA256       string `json:"worker_sha256"`
	BrokerPolicySHA256 string `json:"broker_policy_sha256"`
	WorkerPolicySHA256 string `json:"worker_policy_sha256"`
	Signature          string `json:"signature"`
}

func verifyNativeSignature(domain string, payload any, signature string) error {
	key, err := hex.DecodeString(pinnedApprovalKeyHex)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return ErrDenied
	}
	sig, err := hex.DecodeString(signature)
	if err != nil || len(sig) != ed25519.SignatureSize || strings.ToLower(signature) != signature {
		return ErrDenied
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return ErrDenied
	}
	message := append([]byte("codemcp.winprovision."+domain+".v1\x00"), encoded...)
	if !ed25519.Verify(ed25519.PublicKey(key), message, sig) {
		return ErrDenied
	}
	return nil
}

func verifyReceiptSignature(receipt Receipt) error {
	unsigned := receipt
	unsigned.Signature = ""
	return verifyNativeSignature("receipt", unsigned, receipt.Signature)
}

func loadNativeManifest() (nativeManifest, error) {
	var manifest nativeManifest
	if verifyInstallerDirectory("approvals") != nil {
		return manifest, ErrUnsafe
	}
	data, err := readApproved(filepath.Join(installerRoot, "manifest.json"))
	if err != nil || json.Unmarshal(data, &manifest) != nil {
		return nativeManifest{}, ErrUnsafe
	}
	unsigned := manifest
	unsigned.Signature = ""
	if err := verifyNativeSignature("manifest", unsigned, manifest.Signature); err != nil {
		return nativeManifest{}, err
	}
	for _, digest := range []string{manifest.ControllerSHA256, manifest.BrokerSHA256, manifest.WorkerSHA256, manifest.BrokerPolicySHA256, manifest.WorkerPolicySHA256} {
		if len(digest) != 64 || strings.ToLower(digest) != digest {
			return nativeManifest{}, ErrUnsafe
		}
		if _, err := hex.DecodeString(digest); err != nil {
			return nativeManifest{}, ErrUnsafe
		}
	}
	return manifest, nil
}

func verifyNativeImage(path, expected string) error {
	if !safeWindowsParents(path) {
		return ErrUnsafe
	}
	ptr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return ErrUnsafe
	}
	handle, err := windows.CreateFile(ptr, windows.GENERIC_READ|windows.READ_CONTROL, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return ErrUnsafe
	}
	file := os.NewFile(uintptr(handle), path)
	defer file.Close()
	var info windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(handle, &info) != nil || info.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 || info.FileSizeHigh != 0 || info.FileSizeLow > 64<<20 {
		return ErrUnsafe
	}
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil || sd == nil {
		return ErrUnsafe
	}
	owner, _, err := sd.Owner()
	system, _ := windows.StringToSid("S-1-5-18")
	admins, _ := windows.StringToSid("S-1-5-32-544")
	if err != nil || owner == nil || !owner.Equals(system) && !owner.Equals(admins) ||
		!aclStrictFile(sd, []*windows.SID{system, admins}, nil) && windowsipc.VerifyPublicExecutableDescriptor(sd) != nil {
		return ErrUnsafe
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(file, 64<<20+1))
	if err != nil || n != int64(info.FileSizeLow) || hex.EncodeToString(h.Sum(nil)) != expected {
		return ErrUnsafe
	}
	return nil
}

func verifyNativeController() error {
	manifest, err := loadNativeManifest()
	if err != nil {
		return err
	}
	path, err := os.Executable()
	if err != nil || !strings.EqualFold(filepath.Clean(path), filepath.Clean(controllerImage)) {
		return ErrDenied
	}
	return verifyNativeImage(path, manifest.ControllerSHA256)
}

func verifyServiceImage(r Resource) error {
	if r.Kind != Service {
		return ErrUnsafe
	}
	manifest, err := loadNativeManifest()
	if err != nil {
		return err
	}
	brokerPolicy, brokerHash, err := windowsipc.ReadServicePolicy()
	if err != nil || brokerHash != manifest.BrokerPolicySHA256 || brokerPolicy.BrokerImageSHA256 != manifest.BrokerSHA256 {
		return ErrUnsafe
	}
	helperPolicy, helperHash, err := windowsipc.ReadWorkerHelperPolicy()
	if err != nil || helperHash != manifest.WorkerPolicySHA256 || helperPolicy.BrokerImageSHA256 != manifest.WorkerSHA256 {
		return ErrUnsafe
	}
	broker, helper, err := protectedServiceSIDs()
	if err != nil || validateServicePolicies(brokerPolicy, helperPolicy, broker.String(), helper.String()) != nil {
		return ErrUnsafe
	}
	var digest string
	switch r.Name {
	case "CodeMCPCredentialBroker":
		digest = manifest.BrokerSHA256
	case "CodeMCPWorkerHelper":
		digest = manifest.WorkerSHA256
	default:
		return ErrUnsafe
	}
	return verifyNativeImage(r.Image, digest)
}
