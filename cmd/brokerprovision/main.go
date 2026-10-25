package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"go.mewis.me/codemcp/internal/credentialbroker/provision"
)

const maxReviewBytes = 256 << 10

var errInvalidReview = errors.New("broker provisioning: invalid, untrusted or changed operator review")

// A reviewed manifest is a *proposal*, not a signed root authorization. This
// command intentionally provides only dry-run/offline diagnostics; real host
// installation must go through an audited independent privileged executor.
type reviewedPlan struct {
	OSReview       provision.LinuxProvisioningPlan `json:"os_review"`
	OSReviewSHA256 string                          `json:"os_review_sha256"`
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdout, os.Stderr); err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	if ctx == nil || stdout == nil || stderr == nil || ctx.Err() != nil {
		return errInvalidReview
	}
	fs := flag.NewFlagSet("brokerprovision", flag.ContinueOnError)
	fs.SetOutput(stderr)
	filename := fs.String("review-file", "", "JSON from credentialbroker --preview-provisioning")
	digest := fs.String("review-sha256", "", "independently reviewed exact OS plan SHA-256")
	op := fs.String("operation", "", "expected install, repair or uninstall operation")
	dryRun := fs.Bool("dry-run", false, "evaluate approved plan without modifying OS accounts or services")
	ack := fs.Bool("operator-reviewed", false, "confirm explicit operator review; not an authorization to mutate")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 0 || *filename == "" || !*dryRun || !*ack || len(*digest) != 64 ||
		(*op != string(provision.Install) && *op != string(provision.Repair) && *op != string(provision.Uninstall)) {
		return errInvalidReview
	}
	for _, r := range *digest {
		if !strings.ContainsRune("0123456789abcdef", r) {
			return errInvalidReview
		}
	}
	info, err := os.Lstat(*filename)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxReviewBytes {
		return errInvalidReview
	}
	f, err := os.Open(*filename)
	if err != nil {
		return errInvalidReview
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !opened.Mode().IsRegular() || !os.SameFile(info, opened) || opened.Size() > maxReviewBytes {
		return errInvalidReview
	}
	data, err := io.ReadAll(io.LimitReader(f, maxReviewBytes+1))
	if err != nil || len(data) == 0 || len(data) > maxReviewBytes || bytes.IndexByte(data, 0) != -1 {
		return errInvalidReview
	}
	var review reviewedPlan
	decoder := json.NewDecoder(bytes.NewReader(data))
	// The exported review contains additional top-level metadata. Extract
	// exactly the declared OS fields while detecting duplicate JSON keys.
	if err := validateReviewJSON(bytes.NewReader(data)); err != nil {
		return errInvalidReview
	}
	var raw map[string]json.RawMessage
	if err := decoder.Decode(&raw); err != nil {
		return errInvalidReview
	}
	for field, required := range map[string]string{
		"read_only": "true", "operator_review_required": "true",
		"protected_credentials_ready": "false", "native_worker_ready": "false",
		"privileged_changes_applied": "false",
	} {
		if string(bytes.TrimSpace(raw[field])) != required {
			return errInvalidReview
		}
	}
	planReader := json.NewDecoder(bytes.NewReader(raw["os_review"]))
	planReader.DisallowUnknownFields()
	if err := planReader.Decode(&review.OSReview); err != nil ||
		json.Unmarshal(raw["os_review_sha256"], &review.OSReviewSHA256) != nil {
		return errInvalidReview
	}
	actual, err := provision.LinuxProvisioningDigest(review.OSReview)
	if err != nil || actual != *digest || review.OSReviewSHA256 != actual || string(review.OSReview.Operation) != *op {
		return errInvalidReview
	}
	result, err := provision.EvaluateLinuxProvisioningExecution(review.OSReview, provision.LinuxExecutionRequest{
		Intent: provision.LinuxExecutionIntent{Operation: provision.Operation(*op), PlanSHA256: *digest, OperatorVerified: true},
		DryRun: true,
	})
	if err != nil || result.Executed || !result.DryRun || !result.AdminRequired {
		return errInvalidReview
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return json.NewEncoder(stdout).Encode(result)
}

func validateReviewJSON(reader io.Reader) error {
	dec := json.NewDecoder(reader)
	if err := rejectDuplicateKeys(dec, 0); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return errInvalidReview
	}
	return nil
}

func rejectDuplicateKeys(dec *json.Decoder, depth int) error {
	if depth > 32 {
		return errInvalidReview
	}
	tok, err := dec.Token()
	if err != nil {
		return errInvalidReview
	}
	delim, ok := tok.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		seen := make(map[string]bool)
		for dec.More() {
			key, err := dec.Token()
			k, valid := key.(string)
			if err != nil || !valid || seen[strings.ToLower(k)] {
				return errInvalidReview
			}
			seen[strings.ToLower(k)] = true
			if err := rejectDuplicateKeys(dec, depth+1); err != nil {
				return err
			}
		}
	case '[':
		for dec.More() {
			if err := rejectDuplicateKeys(dec, depth+1); err != nil {
				return err
			}
		}
	default:
		return errInvalidReview
	}
	end, err := dec.Token()
	if err != nil || (delim == '{' && end != json.Delim('}')) || (delim == '[' && end != json.Delim(']')) {
		return errInvalidReview
	}
	return nil
}
