//go:build linux

package worker

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"os"

	"golang.org/x/sys/unix"
)

const processMaxPacketBytes = 96 * 1024

func readProcessPacket(conn *net.UnixConn, peer *unix.Ucred) ([]byte, []*os.File, error) {
	if conn == nil || peer == nil || peer.Pid <= 0 {
		return nil, nil, ErrIdentity
	}
	raw, err := conn.SyscallConn()
	if err != nil {
		return nil, nil, err
	}
	var socketErr error
	if err := raw.Control(func(fd uintptr) {
		socketErr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_PASSCRED, 1)
	}); err != nil {
		return nil, nil, err
	}
	if socketErr != nil {
		return nil, nil, socketErr
	}
	data := make([]byte, processMaxPacketBytes+5)
	control := make([]byte, 4096)
	var n, oobn, flags int
	var recvErr error
	if err := raw.Read(func(fd uintptr) bool {
		n, oobn, flags, _, recvErr = unix.Recvmsg(int(fd), data, control, unix.MSG_CMSG_CLOEXEC)
		return recvErr != unix.EAGAIN && recvErr != unix.EWOULDBLOCK && recvErr != unix.EINTR
	}); err != nil {
		return nil, nil, err
	}
	if recvErr != nil {
		return nil, nil, recvErr
	}
	var received []int
	defer func() {
		for _, fd := range received {
			_ = unix.Close(fd)
		}
	}()
	messages, err := unix.ParseSocketControlMessage(control[:oobn])
	if err != nil {
		return nil, nil, fmt.Errorf("invalid ancillary control: %w", err)
	}
	for _, message := range messages {
		if message.Header.Level == unix.SOL_SOCKET && message.Header.Type == unix.SCM_RIGHTS {
			fds, parseErr := unix.ParseUnixRights(&message)
			received = append(received, fds...)
			if parseErr != nil {
				return nil, nil, fmt.Errorf("invalid descriptor control: %w", parseErr)
			}
		}
	}
	credentials := 0
	rights := 0
	for _, message := range messages {
		if message.Header.Level != unix.SOL_SOCKET {
			return nil, nil, ErrIdentity
		}
		switch message.Header.Type {
		case unix.SCM_CREDENTIALS:
			credentials++
			ucred, parseErr := unix.ParseUnixCredentials(&message)
			if parseErr != nil || ucred.Pid != peer.Pid || ucred.Uid != peer.Uid || ucred.Gid != peer.Gid {
				return nil, nil, ErrIdentity
			}
		case unix.SCM_RIGHTS:
			rights++
		default:
			return nil, nil, ErrIdentity
		}
	}
	if flags&(unix.MSG_TRUNC|unix.MSG_CTRUNC) != 0 || credentials != 1 || rights > 1 || len(received) != 0 && len(received) != 3 {
		return nil, nil, ErrIdentity
	}
	if n < 4 {
		return nil, nil, ErrIdentity
	}
	length := binary.BigEndian.Uint32(data[:4])
	if length > processMaxPacketBytes || int(length) != n-4 {
		return nil, nil, ErrIdentity
	}
	files := make([]*os.File, len(received))
	for i, fd := range received {
		files[i] = os.NewFile(uintptr(fd), fmt.Sprintf("process-packet-%d", i))
		if files[i] == nil {
			for _, file := range files[:i] {
				_ = file.Close()
			}
			received = received[i:]
			return nil, nil, errors.New("cannot wrap received descriptor")
		}
	}
	received = nil
	return append([]byte(nil), data[4:n]...), files, nil
}

func writeProcessPacket(conn *net.UnixConn, body []byte, files []*os.File) error {
	if conn == nil || len(body) > processMaxPacketBytes || len(files) != 0 && len(files) != 3 {
		return ErrIdentity
	}
	var descriptors []int
	for _, file := range files {
		if file == nil {
			return ErrIdentity
		}
		fd := int(file.Fd())
		if fd < 0 {
			return ErrIdentity
		}
		if _, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0); err != nil {
			return errors.Join(ErrIdentity, err)
		}
		descriptors = append(descriptors, fd)
	}
	packet := make([]byte, 4+len(body))
	binary.BigEndian.PutUint32(packet[:4], uint32(len(body)))
	copy(packet[4:], body)
	var control []byte
	if len(descriptors) != 0 {
		control = unix.UnixRights(descriptors...)
	}
	n, oobn, err := conn.WriteMsgUnix(packet, control, nil)
	if err != nil {
		return err
	}
	if n != len(packet) || oobn != len(control) {
		return ErrIdentity
	}
	return nil
}
