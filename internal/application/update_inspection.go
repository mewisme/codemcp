package application

import (
	"context"
	"errors"
	"strings"

	updatepkg "go.mewis.me/codemcp/internal/update"
)

type updateInspection struct {
	Current string           `json:"current"`
	Latest  string           `json:"latest"`
	Status  updatepkg.Status `json:"status"`
}

func inspectUpdate(ctx context.Context) (updateInspection, error) {
	result, err := CheckForUpdate(ctx)
	if err != nil {
		return updateInspection{}, err
	}
	return projectUpdateInspection(result)
}

func projectUpdateInspection(result updatepkg.CheckResult) (updateInspection, error) {
	valid := func(value string) bool {
		return len(value) > 0 && len(value) <= 128 && !strings.ContainsAny(value, "\r\n\t<>\x00")
	}
	if !valid(result.Current) || !valid(result.Latest) {
		return updateInspection{}, errors.New("invalid update version metadata")
	}
	switch result.Status {
	case updatepkg.StatusAvailable, updatepkg.StatusUpToDate, updatepkg.StatusAhead, updatepkg.StatusDevelopment:
	default:
		return updateInspection{}, errors.New("invalid update status")
	}
	return updateInspection{Current: result.Current, Latest: result.Latest, Status: result.Status}, nil
}
