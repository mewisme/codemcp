//go:build !windows

package desktoptransport

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

func listenNative(root string, _ desktopprotocol.RuntimeBinding) (transportListener, error) {
	dir, path := unixSocketLocation(root)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	// #nosec G302 -- a Unix socket directory requires execute permission; 0700 is current-user only.
	if err := os.Chmod(dir, 0700); err != nil {
		return nil, err
	}
	if err := cleanupStaleUnixSocket(path); err != nil {
		return nil, err
	}
	listener, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0600); err != nil {
		_ = listener.Close()
		_ = os.Remove(path)
		return nil, err
	}
	return &unixTransportListener{
		netTransportListener: netTransportListener{
			listener: listener,
			endpoint: Endpoint{
				Kind:     EndpointUnixSocket,
				Address:  path,
				Ready:    true,
				Channels: []desktopprotocol.ChannelRole{desktopprotocol.ChannelControl, desktopprotocol.ChannelStream},
			},
			check: validateUnixPeer,
		},
		path: path,
	}, nil
}

func unixSocketLocation(root string) (string, string) {
	dir := filepath.Join(filepath.Clean(root), "state", "desktop")
	path := filepath.Join(dir, "runtime.sock")
	if len(path) <= 100 {
		return dir, path
	}
	sum := sha256.Sum256([]byte(filepath.Clean(root)))
	dir = filepath.Join(os.TempDir(), "codemcp-desktop-"+strconv.Itoa(os.Getuid()))
	path = filepath.Join(dir, fmt.Sprintf("%x.sock", sum[:8]))
	return dir, path
}

type unixTransportListener struct {
	netTransportListener
	path string
}

func (listener *unixTransportListener) Close() error {
	err := listener.netTransportListener.Close()
	removeErr := os.Remove(listener.path)
	if errors.Is(removeErr, os.ErrNotExist) {
		removeErr = nil
	}
	if err != nil {
		return err
	}
	return removeErr
}

func cleanupStaleUnixSocket(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("desktop socket path exists and is not a socket: %s", path)
	}
	conn, dialErr := net.DialTimeout("unix", path, 75*time.Millisecond)
	if dialErr == nil {
		_ = conn.Close()
		return fmt.Errorf("desktop socket is already active: %s", path)
	}
	return os.Remove(path)
}

func dialNamedPipe(context.Context, string) (io.ReadWriteCloser, error) {
	return nil, errors.New("named pipes are unavailable on this platform")
}
