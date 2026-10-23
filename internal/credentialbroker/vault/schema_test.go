package vault

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"strings"
	"testing"
)

func TestCanonicalSchemaRequiresExactIntegrityConstraints(t *testing.T) {
	seen := make(map[string]bool)
	for _, definition := range schemaDefinitions {
		if seen[definition.name] || definition.name == "" || definition.ddl == "" {
			t.Fatal("duplicate or empty schema definition")
		}
		seen[definition.name] = true
		withoutIfNotExists := strings.Replace(definition.ddl, " IF NOT EXISTS", "", 1)
		if canonicalDDL(withoutIfNotExists) != canonicalDDL(definition.ddl) {
			t.Fatalf("schema equivalence failed for %s", definition.name)
		}
	}
	if !strings.Contains(createReceipts, "result_authenticator BLOB NOT NULL CHECK (length(result_authenticator) = 32)") {
		t.Fatal("mutation receipt lacks an authenticated outcome")
	}
	mutated := strings.Replace(createRevisions, "ON DELETE RESTRICT", "ON DELETE CASCADE", 1)
	if canonicalDDL(mutated) == canonicalDDL(createRevisions) {
		t.Fatal("weakened foreign key accepted as canonical")
	}
	mutated = strings.Replace(createEntries, "scope_tag BLOB NOT NULL UNIQUE", "scope_tag BLOB NOT NULL", 1)
	if canonicalDDL(mutated) == canonicalDDL(createEntries) {
		t.Fatal("missing credential identity uniqueness accepted as canonical")
	}
}

func TestSchemaInspectionRejectsPartialAndUnexpectedObjects(t *testing.T) {
	objects := make([][]driver.Value, 0, len(schemaDefinitions))
	for _, definition := range schemaDefinitions {
		objects = append(objects, []driver.Value{"table", definition.name, definition.ddl})
	}
	inspect := func(rows [][]driver.Value) (int, error) {
		db := sql.OpenDB(vaultFixtureConnector{
			columns: []string{"type", "name", "sql"},
			rows:    rows,
		})
		defer db.Close()
		conn, err := db.Conn(context.Background())
		if err != nil {
			return 0, err
		}
		defer conn.Close()
		return inspectSchema(context.Background(), conn)
	}
	if count, err := inspect(objects); err != nil || count != len(schemaDefinitions) {
		t.Fatalf("valid canonical schema rejected: count=%d error=%v", count, err)
	}
	if count, err := inspect(nil); err != nil || count != 0 {
		t.Fatalf("empty schema did not remain explicit initialization candidate: count=%d error=%v", count, err)
	}
	if _, err := inspect([][]driver.Value{{"table", "sqlite_stat1", "CREATE TABLE sqlite_stat1(tbl,idx,stat)"}}); !errors.Is(err, ErrIncompatible) {
		t.Fatalf("database with orphan SQLite metadata was treated as new: %v", err)
	}
	if _, err := inspect(objects[:1]); !errors.Is(err, ErrIncompatible) {
		t.Fatalf("partially initialized schema accepted: %v", err)
	}
	rogue := append(append([][]driver.Value(nil), objects...), []driver.Value{"trigger", "vault_audit", "CREATE TRIGGER vault_audit AFTER UPDATE ON vault_entries BEGIN SELECT 1; END"})
	if _, err := inspect(rogue); !errors.Is(err, ErrIncompatible) {
		t.Fatalf("unexpected trigger accepted: %v", err)
	}
	weakened := append([][]driver.Value(nil), objects...)
	weakened[2] = []driver.Value{"table", "vault_revisions", strings.Replace(createRevisions, "ON DELETE RESTRICT", "ON DELETE CASCADE", 1)}
	if _, err := inspect(weakened); !errors.Is(err, ErrIncompatible) {
		t.Fatalf("altered SQLite schema accepted: %v", err)
	}
}
