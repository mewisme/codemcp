package darwinprovision

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/credentialbroker/macipc"
)

var (
	ErrAuthority   = errors.New("darwinprovision: root operator approval required")
	ErrUnsafe      = errors.New("darwinprovision: unsafe or orphaned OS resource")
	ErrUnsupported = errors.New("darwinprovision: native macOS root authority unavailable")
)

type Operation string

const (
	Install   Operation = "install"
	Repair    Operation = "repair"
	Uninstall Operation = "uninstall"
)

type Kind string

const (
	Account Kind = "account"
	Plist   Kind = "plist"
)

const (
	BrokerName       = "_codemcp_broker"
	WorkerName       = "_codemcp_worker"
	BrokerLabel      = "me.mewis.codemcp.broker"
	HelperLabel      = "me.mewis.codemcp.helper"
	BrokerPlist      = "/Library/LaunchDaemons/" + BrokerLabel + ".plist"
	HelperPlist      = "/Library/LaunchDaemons/" + HelperLabel + ".plist"
	BrokerExecutable = "/Library/PrivilegedHelperTools/me.mewis.codemcp.broker"
	HelperExecutable = "/Library/PrivilegedHelperTools/me.mewis.codemcp.helper"
)

type Identity struct {
	Name string `json:"name"`
	UID  uint32 `json:"uid"`
	GID  uint32 `json:"gid"`
}

type Config struct {
	Controller         Identity        `json:"controller"`
	Broker             Identity        `json:"broker"`
	Worker             Identity        `json:"worker"`
	BrokerBinary       BinarySignature `json:"broker_binary"`
	HelperBinary       BinarySignature `json:"helper_binary"`
	BrokerPolicySHA256 string          `json:"broker_policy_sha256"`
}

type BinarySignature struct {
	SHA256 string `json:"sha256"`
	TeamID string `json:"team_id"`
}

func brokerHelperPolicyMatchesConfig(c Config, p macipc.BrokerPolicy, helper macipc.Config, digest string) bool {
	return digest == p.HelperPolicySHA256 && macipc.BrokerPolicyMatchesHelper(p, helper) &&
		(helper.Worker == nil || helper.Worker.WorkerGID == c.Worker.GID)
}

func (s BinarySignature) valid() bool {
	if len(s.SHA256) != 64 || len(s.TeamID) != 10 {
		return false
	}
	for _, c := range s.SHA256 {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	for _, c := range s.TeamID {
		if !(c >= 'A' && c <= 'Z' || c >= '0' && c <= '9') {
			return false
		}
	}
	return true
}

type Resource struct {
	Kind   Kind   `json:"kind"`
	Name   string `json:"name"`
	UID    uint32 `json:"uid,omitempty"`
	GID    uint32 `json:"gid,omitempty"`
	Digest string `json:"digest,omitempty"`
}

type Proposal struct {
	Platform  string     `json:"platform"`
	Operation Operation  `json:"operation"`
	Config    Config     `json:"config"`
	Resources []Resource `json:"resources"`
}

type Receipt struct {
	ProposalDigest string    `json:"proposal_digest"`
	Operation      Operation `json:"operation"`
	OperatorUID    uint32    `json:"operator_uid"`
	Nonce          string    `json:"nonce"`
	ExpiresAt      int64     `json:"expires_at"`
}

type Observation struct {
	Exists bool
	Owned  bool
	Digest string
	UID    uint32
	GID    uint32
}

type Step struct {
	Action   string
	Resource Resource
}

type Result struct {
	Changed                bool
	ReconciliationRequired bool
	Steps                  []Step
}

type Authority interface {
	Consume(context.Context, Proposal, Receipt) error
}

type Host interface {
	Inspect(context.Context, Resource) (Observation, error)
	Apply(context.Context, Operation, Resource) error
	Undo(context.Context, Operation, Resource) error
	Begin(context.Context, Proposal, Receipt) error
	Checkpoint(context.Context, Step) error
	Finish(context.Context) error
}

func (c Config) Validate() error {
	identities := []Identity{c.Controller, c.Broker, c.Worker}
	if c.Broker.Name != BrokerName || c.Worker.Name != WorkerName ||
		len(c.BrokerPolicySHA256) != 64 || strings.Trim(c.BrokerPolicySHA256, "0123456789abcdef") != "" ||
		!c.BrokerBinary.valid() || !c.HelperBinary.valid() || c.BrokerBinary.TeamID != c.HelperBinary.TeamID ||
		c.Controller.Name == "" || strings.HasPrefix(c.Controller.Name, "-") ||
		len(c.Controller.Name) > 64 || strings.ContainsAny(c.Controller.Name, "/\\: \t\r\n") ||
		strings.Contains(c.Controller.Name, "..") {
		return ErrUnsafe
	}
	for _, ch := range c.Controller.Name {
		if !(ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || ch == '_' || ch == '-' || ch == '.') {
			return ErrUnsafe
		}
	}
	ids, groups, names := map[uint32]bool{}, map[uint32]bool{}, map[string]bool{}
	for i, id := range identities {
		if id.UID < 100 || id.UID > 1<<31-1 || id.GID == 0 || id.GID > 1<<31-1 || i != 0 && id.GID < 100 ||
			ids[id.UID] || groups[id.GID] || names[id.Name] {
			return ErrUnsafe
		}
		ids[id.UID], groups[id.GID], names[id.Name] = true, true, true
	}
	return nil
}

func brokerPolicyMatchesConfig(c Config, p macipc.BrokerPolicy, digest string) bool {
	return c.Validate() == nil && p.Validate() == nil && digest == c.BrokerPolicySHA256 &&
		p.BrokerUID == c.Broker.UID && p.BrokerGID == c.Broker.GID && p.ControllerUID == c.Controller.UID &&
		p.ControllerGID == c.Controller.GID && p.WorkerUID == c.Worker.UID && p.SocketGID != c.Worker.GID &&
		p.BrokerImageSHA256 == c.BrokerBinary.SHA256
}

func validPrivateGroupRecord(group []byte, r Resource) bool {
	if len(group) == 0 || group[0] == ' ' || group[0] == '\t' ||
		bytes.Contains(group, []byte("GroupMembership:")) || bytes.Contains(group, []byte("GroupMembers:")) {
		return false
	}
	groupAttrs := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(string(group)), "\n") {
		if strings.HasPrefix(line, " ") || strings.HasPrefix(line, "\t") {
			return false
		}
		key, value, ok := strings.Cut(line, ": ")
		if ok && (key == "PrimaryGroupID" || key == "RecordName") {
			if _, duplicate := groupAttrs[key]; duplicate {
				return false
			}
			groupAttrs[key] = value
		}
	}
	return groupAttrs["PrimaryGroupID"] == strconv.FormatUint(uint64(r.GID), 10) && groupAttrs["RecordName"] == r.Name
}

func verifyControllerGroupIsolation(ctx context.Context, commands CommandRunner, c Config) error {
	if ctx == nil || ctx.Err() != nil || commands == nil || c.Controller.Name == "" || c.Controller.GID == 0 ||
		c.Broker.GID == 0 || c.Worker.GID == 0 {
		return ErrUnsafe
	}
	out, err := commands.Run(ctx, "/usr/bin/id", "-G", c.Controller.Name)
	if err != nil || len(out) == 0 {
		return ErrUnsafe
	}
	seen := map[uint64]bool{}
	for _, value := range strings.Fields(string(out)) {
		gid, parseErr := strconv.ParseUint(value, 10, 32)
		if parseErr != nil || gid == 0 || gid == uint64(c.Broker.GID) || gid == uint64(c.Worker.GID) || seen[gid] {
			return ErrUnsafe
		}
		seen[gid] = true
	}
	if !seen[uint64(c.Controller.GID)] {
		return ErrUnsafe
	}
	return nil
}

func plist(label, executable, user, group string, arguments ...string) []byte {
	var args strings.Builder
	for _, value := range append([]string{executable}, arguments...) {
		args.WriteString("<string>")
		_ = xml.EscapeText(&args, []byte(value))
		args.WriteString("</string>")
	}
	return []byte("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict>\n" +
		"<key>Label</key><string>" + label + "</string>\n" +
		"<key>ProgramArguments</key><array>" + args.String() + "</array>\n" +
		"<key>UserName</key><string>" + user + "</string>\n" +
		"<key>GroupName</key><string>" + group + "</string>\n" +
		"<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n</dict></plist>\n")
}

func FixedPlists() map[string][]byte {
	return map[string][]byte{
		BrokerPlist: plist(BrokerLabel, BrokerExecutable, BrokerName, BrokerName, "--service-policy="+macipc.BrokerPolicyPath),
		HelperPlist: plist(HelperLabel, HelperExecutable, "root", "wheel"),
	}
}

func Preview(c Config, operation Operation) (Proposal, error) {
	if err := c.Validate(); err != nil {
		return Proposal{}, err
	}
	if operation != Install && operation != Repair && operation != Uninstall {
		return Proposal{}, ErrUnsafe
	}
	files := FixedPlists()
	sumBroker := sha256.Sum256(files[BrokerPlist])
	sumHelper := sha256.Sum256(files[HelperPlist])
	return Proposal{Platform: "darwin", Operation: operation, Config: c, Resources: []Resource{
		{Kind: Account, Name: BrokerName, UID: c.Broker.UID, GID: c.Broker.GID},
		{Kind: Account, Name: WorkerName, UID: c.Worker.UID, GID: c.Worker.GID},
		{Kind: Plist, Name: BrokerPlist, Digest: hex.EncodeToString(sumBroker[:])},
		{Kind: Plist, Name: HelperPlist, Digest: hex.EncodeToString(sumHelper[:])},
	}}, nil
}

func Digest(p Proposal) (string, error) {
	want, err := Preview(p.Config, p.Operation)
	if err != nil || p.Platform != "darwin" || len(p.Resources) != len(want.Resources) {
		return "", ErrUnsafe
	}
	for i := range want.Resources {
		if p.Resources[i] != want.Resources[i] {
			return "", ErrUnsafe
		}
	}
	data, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}

func validReceipt(p Proposal, r Receipt, now time.Time) bool {
	digest, err := Digest(p)
	if err != nil || r.ProposalDigest != digest || r.Operation != p.Operation || r.OperatorUID != p.Config.Controller.UID ||
		len(r.Nonce) != 64 || r.ExpiresAt < now.Unix() || r.ExpiresAt > now.Add(5*time.Minute).Unix() {
		return false
	}
	for _, c := range r.Nonce {
		if !strings.ContainsRune("0123456789abcdef", c) {
			return false
		}
	}
	return true
}

func matching(r Resource, o Observation) bool {
	if !o.Exists || !o.Owned {
		return false
	}
	if r.Kind == Account {
		return r.UID == o.UID && r.GID == o.GID
	}
	return r.Digest == o.Digest
}

func Execute(ctx context.Context, p Proposal, r Receipt, auth Authority, host Host) (result Result, err error) {
	if ctx == nil || ctx.Err() != nil || auth == nil || host == nil || !validReceipt(p, r, time.Now()) {
		return result, ErrAuthority
	}
	if _, systemHost := host.(*SystemHost); systemHost {
		switch auth.(type) {
		case SystemAuthority, *SystemAuthority:
		default:
			return result, ErrAuthority
		}
	}
	if err = auth.Consume(ctx, p, r); err != nil {
		return result, fmt.Errorf("%w: %v", ErrAuthority, err)
	}
	if err = host.Begin(ctx, p, r); err != nil {
		return result, fmt.Errorf("%w: begin durable intent: %v", ErrUnsafe, err)
	}
	if closer, ok := host.(interface{ Close() error }); ok {
		defer closer.Close()
	}
	order := append([]Resource(nil), p.Resources...)
	if p.Operation == Uninstall {
		for i, j := 0, len(order)-1; i < j; i, j = i+1, j-1 {
			order[i], order[j] = order[j], order[i]
		}
	}
	applied := []Resource{}
	defer func() {
		if err == nil {
			return
		}
		rollback, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		for i := len(applied) - 1; i >= 0; i-- {
			res := applied[i]
			o, e := host.Inspect(rollback, res)
			if e != nil || !matching(res, o) || host.Undo(rollback, p.Operation, res) != nil {
				result.ReconciliationRequired = true
			} else {
				result.Steps = append(result.Steps, Step{Action: "rollback", Resource: res})
			}
		}
	}()
	// Preflight every resource before a single mutation, including ownership.
	observed := make(map[string]Observation, len(order))
	for _, res := range order {
		if filepath.IsAbs(res.Name) && filepath.Clean(res.Name) != res.Name {
			return result, ErrUnsafe
		}
		o, e := host.Inspect(ctx, res)
		if e != nil || o.Exists && (!o.Owned || p.Operation == Uninstall && !matching(res, o)) {
			return result, ErrUnsafe
		}
		observed[res.Name] = o
	}
	for _, res := range order {
		o := observed[res.Name]
		if p.Operation == Repair && o.Exists && !matching(res, o) {
			return result, ErrUnsafe
		}
		if p.Operation == Install && o.Exists && !matching(res, o) {
			return result, ErrUnsafe
		}
		if p.Operation == Uninstall && !o.Exists {
			continue
		}
		if p.Operation == Repair && matching(res, o) {
			continue
		}
		if p.Operation == Install && matching(res, o) {
			continue
		}
		if e := host.Checkpoint(ctx, Step{Action: "pending", Resource: res}); e != nil {
			return result, errors.Join(ErrUnsafe, e)
		}
		if e := host.Apply(ctx, p.Operation, res); e != nil {
			result.ReconciliationRequired = true
			return result, errors.Join(ErrUnsafe, e)
		}
		after, e := host.Inspect(ctx, res)
		if e != nil || (p.Operation != Uninstall && !matching(res, after)) ||
			(p.Operation == Uninstall && after.Exists) {
			result.ReconciliationRequired = true
			return result, ErrUnsafe
		}
		if e := host.Checkpoint(ctx, Step{Action: "applied", Resource: res}); e != nil {
			result.ReconciliationRequired = true
			return result, errors.Join(ErrUnsafe, e)
		}
		applied = append(applied, res)
		result.Steps = append(result.Steps, Step{Action: string(p.Operation), Resource: res})
		result.Changed = true
	}
	if verifier, ok := host.(interface {
		VerifyActivation(context.Context, Proposal) error
	}); ok && p.Operation != Uninstall {
		if e := verifier.VerifyActivation(ctx, p); e != nil {
			result.ReconciliationRequired = true
			return result, errors.Join(ErrUnsafe, e)
		}
	}
	if e := host.Finish(ctx); e != nil {
		result.ReconciliationRequired = true
		return result, errors.Join(ErrUnsafe, e)
	}
	return result, nil
}
