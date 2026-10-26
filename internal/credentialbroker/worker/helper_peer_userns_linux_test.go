//go:build linux

package worker

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func mappedUsernsPrincipals(path string) ([]uint32, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var ids []uint32
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 3 {
			return nil, ErrIdentity
		}
		start, e1 := strconv.ParseUint(fields[0], 10, 32)
		count, e2 := strconv.ParseUint(fields[2], 10, 32)
		if e1 != nil || e2 != nil || count == 0 || start+count > 1<<32 {
			return nil, ErrIdentity
		}
		for id := start; id < start+count && len(ids) < 2; id++ {
			if id != 0 {
				ids = append(ids, uint32(id))
			}
		}
		if len(ids) == 2 {
			break
		}
	}
	if len(ids) != 2 {
		return nil, ErrIdentity
	}
	return ids, nil
}

func TestRootlessHelperKernelPeerCredentials(t *testing.T) {
	if os.Getenv("CM_WORKER_TEST_PEER_CHILD") == "1" {
		conn, err := net.DialTimeout("unix", os.Getenv("CM_WORKER_TEST_ABSTRACT_SOCKET"), 3*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		if _, err := conn.Write([]byte{1}); err != nil {
			t.Fatal(err)
		}
		return
	}
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	if os.Getenv("CM_WORKER_ROOTLESS_USERNS_TEST") != "1" {
		t.Skip("opt-in: execute inside an already provisioned rootless user namespace with at least two mapped nonroot UIDs/GIDs")
	}
	if os.Getuid() != 0 || os.Geteuid() != 0 || linuxInitialNamespaceRoot() || !errors.Is(linuxHelperPrivileges(), ErrUnprovisioned) {
		t.Fatal("positive peer fixture must not acquire production root helper privileges")
	}
	uids, uidErr := mappedUsernsPrincipals("/proc/self/uid_map")
	gids, gidErr := mappedUsernsPrincipals("/proc/self/gid_map")
	if uidErr != nil || gidErr != nil {
		t.Skipf("preprovisioned namespace lacks two subordinate principals: uid=%v gid=%v", uidErr, gidErr)
	}
	if err := withBrokerLeaseFileIdentity(Config{BrokerUID: uids[0], BrokerGID: gids[0]}, func() error {
		uid, ue := currentLinuxFilesystemID(unix.SYS_SETFSUID)
		gid, ge := currentLinuxFilesystemID(unix.SYS_SETFSGID)
		if ue != nil || ge != nil || uid != uids[0] || gid != gids[0] {
			return ErrIdentity
		}
		return nil
	}); err != nil {
		t.Fatalf("mapped broker file identity cannot be selected: %v", err)
	}
	uid, ue := currentLinuxFilesystemID(unix.SYS_SETFSUID)
	gid, ge := currentLinuxFilesystemID(unix.SYS_SETFSGID)
	if ue != nil || ge != nil || uid != 0 || gid != 0 {
		t.Fatal("rootless fixture did not restore helper filesystem identity")
	}
	var nonce [12]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		t.Fatal(err)
	}
	address := "@cm-worker-peer-" + hex.EncodeToString(nonce[:])
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: address, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	for i, uid := range uids {
		cmd := exec.Command(os.Args[0], "-test.run=^TestRootlessHelperKernelPeerCredentials$")
		cmd.Env = append(os.Environ(), "CM_WORKER_TEST_PEER_CHILD=1", "CM_WORKER_TEST_ABSTRACT_SOCKET="+address)
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uid, Gid: gids[i], NoSetGroups: true}, Pdeathsig: syscall.SIGKILL}
		if err := listener.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatalf("mapped principal %d cannot start: %v", uid, err)
		}
		conn, err := listener.AcceptUnix()
		if err != nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			t.Fatal(err)
		}
		peer, err := helperKernelPeer(conn)
		if err != nil || peer.Uid != uid || peer.Gid != gids[i] || helperPeerAllowed(peer, uids[0], gids[0]) != (i == 0) || helperPeerAllowed(peer, uid, gids[1-i]) {
			_ = conn.Close()
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			t.Fatalf("kernel credential mismatch for mapped peer %d: peer=%+v err=%v", uid, peer, err)
		}
		var payload [1]byte
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, err = conn.Read(payload[:])
		_ = conn.Close()
		if err != nil || payload[0] != 1 {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			t.Fatalf("mapped peer did not complete IPC exchange: %v", err)
		}
		if err := cmd.Wait(); err != nil {
			t.Fatalf("mapped peer subprocess failed: %v", err)
		}
	}
}
