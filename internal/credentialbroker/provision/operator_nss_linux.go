//go:build linux

package provision

import (
	"context"
	"errors"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

const linuxNSSMaximumBytes = 8192

type linuxNSSOutput struct{ data []byte }

func (w *linuxNSSOutput) Write(p []byte) (int, error) {
	if len(p) > linuxNSSMaximumBytes-len(w.data) {
		return 0, ErrIdentity
	}
	w.data = append(w.data, p...)
	return len(p), nil
}

func linuxGetentRecord(database, key string) (string, bool, error) {
	if (database != "passwd" && database != "group") || key == "" ||
		strings.ContainsAny(key, ":\r\n\x00") {
		return "", false, ErrIdentity
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "/usr/bin/getent", database, key)
	command.WaitDelay = time.Second
	var output linuxNSSOutput
	command.Stdout, command.Stderr = &output, io.Discard
	err := command.Run()
	if err != nil {
		var exit *exec.ExitError
		if ctx.Err() == nil && errors.As(err, &exit) && exit.ExitCode() == 2 && len(output.data) == 0 {
			return "", false, nil
		}
		return "", false, errors.Join(ErrIdentity, err)
	}
	value := strings.TrimSuffix(string(output.data), "\n")
	if value == "" || strings.ContainsAny(value, "\r\n\x00") {
		return "", false, ErrIdentity
	}
	return value, true, nil
}

func linuxNSSRecords(getent func(string, string) (string, bool, error), database, name string, id int) (string, bool, error) {
	if getent == nil {
		return "", false, ErrIdentity
	}
	byName, named, nameErr := getent(database, name)
	byID, numbered, idErr := getent(database, strconv.Itoa(id))
	if nameErr != nil || idErr != nil {
		return "", false, errors.Join(ErrIdentity, nameErr, idErr)
	}
	if named != numbered || named && (byName == "" || byName != byID) {
		return "", false, ErrIdentity
	}
	return byName, named, nil
}

func verifyLinuxPrincipalNSS(expected ExpectedPrincipal, present bool, getent func(string, string) (string, bool, error)) error {
	passwd, userPresent, err := linuxNSSRecords(getent, "passwd", expected.Account, expected.UID)
	if err != nil {
		return err
	}
	group, groupPresent, err := linuxNSSRecords(getent, "group", expected.Account, expected.GID)
	if err != nil {
		return err
	}
	if userPresent != present || groupPresent != present {
		return ErrIdentity
	}
	if !present {
		return nil
	}
	u, g := strings.Split(passwd, ":"), strings.Split(group, ":")
	if len(u) != 7 || len(g) != 4 || u[0] != expected.Account ||
		u[2] != strconv.Itoa(expected.UID) || u[3] != strconv.Itoa(expected.GID) ||
		u[5] != "/nonexistent" || u[6] != "/usr/sbin/nologin" ||
		g[0] != expected.Account || g[2] != strconv.Itoa(expected.GID) || g[3] != "" {
		return ErrIdentity
	}
	return nil
}

func verifyLinuxSocketGroupNSS(access OperatorSocketAccess, controller string, present bool, getent func(string, string) (string, bool, error)) error {
	group, found, err := linuxNSSRecords(getent, "group", access.Group, access.GID)
	if err != nil {
		return err
	}
	if found != present {
		return ErrIdentity
	}
	if !present {
		return nil
	}
	fields := strings.Split(group, ":")
	if len(fields) != 4 || fields[0] != access.Group ||
		fields[2] != strconv.Itoa(access.GID) || fields[3] != controller {
		return ErrIdentity
	}
	return nil
}
