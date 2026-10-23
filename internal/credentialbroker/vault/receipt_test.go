package vault

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"io"
	"testing"
)

type vaultFixtureConnector struct {
	row     []driver.Value
	rows    [][]driver.Value
	columns []string
}

func (c vaultFixtureConnector) Connect(context.Context) (driver.Conn, error) {
	rows := c.rows
	if rows == nil && c.row != nil {
		rows = [][]driver.Value{c.row}
	}
	return &vaultFixtureConnection{rows: rows, columns: c.columns}, nil
}

func (c vaultFixtureConnector) Driver() driver.Driver { return vaultFixtureDriver{} }

type vaultFixtureDriver struct{}

func (vaultFixtureDriver) Open(string) (driver.Conn, error) {
	return nil, errors.New("receipt fixture must use its connector")
}

type vaultFixtureConnection struct {
	rows    [][]driver.Value
	columns []string
}

func (*vaultFixtureConnection) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("receipt fixture does not prepare statements")
}

func (*vaultFixtureConnection) Close() error { return nil }

func (*vaultFixtureConnection) Begin() (driver.Tx, error) {
	return nil, errors.New("receipt fixture does not begin transactions")
}

func (c *vaultFixtureConnection) QueryContext(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
	return &vaultFixtureRows{rows: c.rows, columns: c.columns}, nil
}

type vaultFixtureRows struct {
	rows    [][]driver.Value
	columns []string
	index   int
}

func (r *vaultFixtureRows) Columns() []string {
	if r.columns != nil {
		return r.columns
	}
	return []string{
		"request_digest", "result_authenticator", "entry_id", "operation", "generation",
		"selected_revision", "pinned", "value_revision", "changed", "created", "committed_ns",
	}
}

func (*vaultFixtureRows) Close() error { return nil }

func (r *vaultFixtureRows) Next(dest []driver.Value) error {
	if r.index >= len(r.rows) {
		return io.EOF
	}
	copy(dest, r.rows[r.index])
	r.index++
	return nil
}

func TestMutationReceiptReplayAuthenticatesStoredOutcome(t *testing.T) {
	v := testVault()
	scope := Scope{Domain: "oauth", Account: "isolated-account", Name: "token"}
	tag := v.receiptTag(scope, "receipt-replay-request-00001")
	digest := v.requestDigest(scope, opSet, Expected{Generation: 1}, 0, v.fingerprint(scope, []byte("value")))
	result := Result{State: State{Generation: 2, Revision: 1}, ValueRevision: 1, Changed: true}
	const entryID, committedNS int64 = 31, 1000000
	mac := v.receiptAuthenticator(tag, digest, entryID, opSet, result, committedNS)
	row := []driver.Value{
		digest[:], mac[:], entryID, int64(opSet), result.State.Generation, result.State.Revision,
		int64(0), result.ValueRevision, int64(1), int64(0), committedNS,
	}
	check := func(t *testing.T, stored []driver.Value, requestedDigest [32]byte) (Result, bool, error) {
		t.Helper()
		db := sql.OpenDB(vaultFixtureConnector{row: stored})
		defer db.Close()
		conn, err := db.Conn(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		return v.readReceipt(context.Background(), conn, tag, requestedDigest, opSet)
	}
	replayed, found, err := check(t, row, digest)
	if err != nil || !found || replayed != result {
		t.Fatalf("valid mutation replay failed: found=%v err=%v", found, err)
	}
	modified := append([]driver.Value(nil), row...)
	modified[4] = int64(3)
	if _, _, err := check(t, modified, digest); !errors.Is(err, ErrIntegrity) {
		t.Fatalf("tampered receipt generation was trusted: %v", err)
	}
	modified = append([]driver.Value(nil), row...)
	modified[2] = int64(32)
	if _, _, err := check(t, modified, digest); !errors.Is(err, ErrIntegrity) {
		t.Fatalf("tampered receipt owner was trusted: %v", err)
	}
	other := v.requestDigest(scope, opSet, Expected{Generation: 2}, 0, v.fingerprint(scope, []byte("value")))
	if _, _, err := check(t, row, other); !errors.Is(err, ErrReceiptConflict) {
		t.Fatalf("reused request identifier was not rejected: %v", err)
	}
}

func TestMutationReceiptAuthenticatorBindsFlagsAndTimestamp(t *testing.T) {
	v := testVault()
	scope := Scope{Domain: "oauth", Account: "account", Name: "refresh"}
	tag := v.receiptTag(scope, "receipt-result-request-00002")
	digest := v.requestDigest(scope, opRegister, Expected{}, 0, [32]byte{})
	result := Result{State: State{Generation: 1}, Changed: true, Created: true}
	base := v.receiptAuthenticator(tag, digest, 17, opRegister, result, 987654)
	for name, change := range map[string]func(*Result){
		"generation": func(r *Result) { r.State.Generation++ },
		"selection":  func(r *Result) { r.State.Revision++ },
		"pin":        func(r *Result) { r.State.Pinned = true },
		"value":      func(r *Result) { r.ValueRevision++ },
		"changed":    func(r *Result) { r.Changed = false },
		"created":    func(r *Result) { r.Created = false },
	} {
		modified := result
		change(&modified)
		if v.receiptAuthenticator(tag, digest, 17, opRegister, modified, 987654) == base {
			t.Fatalf("receipt authenticator omitted %s", name)
		}
	}
	if v.receiptAuthenticator(tag, digest, 17, opRegister, result, 987655) == base ||
		v.receiptAuthenticator(tag, digest, 18, opRegister, result, 987654) == base ||
		v.receiptAuthenticator(tag, digest, 17, opKeep, result, 987654) == base {
		t.Fatal("receipt authenticator omitted transaction identity")
	}
}
