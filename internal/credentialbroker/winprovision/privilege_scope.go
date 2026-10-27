package winprovision

import (
	"context"
	"errors"
)

func finishFilePrivilegeScope(ctx context.Context, restore func() error, operation func() error) (reusable bool, err error) {
	defer func() {
		restoreErr := restore()
		reusable = restoreErr == nil
		err = errors.Join(err, restoreErr)
	}()
	if err := ctx.Err(); err != nil {
		return false, err
	}
	return false, operation()
}
