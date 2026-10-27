package winprovision

import (
	"context"
	"errors"
	"reflect"
	"testing"
)

func TestFilePrivilegeScopeRestoresBeforeCompletionAndQuarantinesFailure(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, failure := range []string{"none", "operation", "restore", "canceled"} {
		t.Run(failure, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var order []string
			operationErr, restoreErr := errors.New("operation failed"), errors.New("restore failed")
			if failure == "canceled" {
				cancel()
			}
			reusable, err := finishFilePrivilegeScope(ctx, func() error {
				order = append(order, "restore")
				if failure == "restore" {
					return restoreErr
				}
				return nil
			}, func() error {
				order = append(order, "operation")
				if failure == "operation" {
					return operationErr
				}
				return nil
			})
			want := []string{"operation", "restore"}
			if failure == "canceled" {
				want = []string{"restore"}
			}
			if !reflect.DeepEqual(order, want) || reusable != (failure != "restore") {
				t.Fatalf("unsafe privilege lifetime: %v %t", order, reusable)
			}
			switch failure {
			case "none":
				if err != nil {
					t.Fatal(err)
				}
			case "operation":
				if !errors.Is(err, operationErr) {
					t.Fatal(err)
				}
			case "restore":
				if !errors.Is(err, restoreErr) {
					t.Fatal(err)
				}
			case "canceled":
				if !errors.Is(err, context.Canceled) {
					t.Fatal(err)
				}
			}
		})
	}
}
