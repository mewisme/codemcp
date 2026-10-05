//go:build !windows && !linux && !darwin

package desktoptransport

import "net"

func validateUnixPeer(net.Conn) error { return nil }

func wslLoopbackSupported() bool { return false }
