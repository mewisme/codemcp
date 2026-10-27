//go:build linux

package worker

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestProcessPacketRejectsConnectionPassedToChild(t *testing.T) {
	if os.Getenv("CM_PROCESS_PACKET_CHILD") == "1" {
		file := os.NewFile(3, "passed-process-connection")
		defer file.Close()
		conn, err := net.FileConn(file)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		if err := writeProcessPacket(conn.(*net.UnixConn), []byte("borrowed connection"), nil); err != nil {
			t.Fatal(err)
		}
		return
	}
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	client, server := helperPacketPair(t)
	peer, err := helperKernelPeer(server)
	if err != nil {
		t.Fatal(err)
	}
	file, err := client.File()
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestProcessPacketRejectsConnectionPassedToChild$")
	cmd.Env = append(os.Environ(), "CM_PROCESS_PACKET_CHILD=1")
	cmd.ExtraFiles = []*os.File{file}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	_, received, readErr := readProcessPacket(server, peer)
	closeProcessStreamFiles(received)
	if readErr == nil {
		t.Error("child borrowed its parent's authenticated process connection")
	}
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
}

func TestProcessPacketRejectedFrameDoesNotLeakDescriptors(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	client, server := helperPacketPair(t)
	peer, err := helperKernelPeer(server)
	if err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	count := func() int {
		entries, err := os.ReadDir("/proc/self/fd")
		if err != nil {
			t.Fatal(err)
		}
		return len(entries)
	}
	before := count()
	for i := 0; i < 32; i++ {
		if _, _, err := client.WriteMsgUnix([]byte{0, 0, 0, 0, 1}, unix.UnixRights(int(file.Fd()), int(file.Fd()), int(file.Fd())), nil); err != nil {
			t.Fatal(err)
		}
		_, received, err := readProcessPacket(server, peer)
		closeProcessStreamFiles(received)
		if err == nil {
			t.Fatal("invalid frame with descriptors admitted")
		}
	}
	if after := count(); after > before {
		t.Fatalf("rejected packets leaked descriptors: before=%d after=%d", before, after)
	}
}

func TestProcessFramingPreservesLegacyHelperPackets(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	client, server := helperPacketPair(t)
	peer, err := helperKernelPeer(server)
	if err != nil {
		t.Fatal(err)
	}
	streams, _ := processSessionStreams(t)
	processBody, err := json.Marshal(processEnvelopeFixture(t))
	if err != nil {
		t.Fatal(err)
	}
	if err := writeProcessPacket(client, processBody, []*os.File{streams.Stdin, streams.Stdout, streams.Stderr}); err != nil {
		t.Fatal(err)
	}
	_, received, err := readProcessPacket(server, peer)
	closeProcessStreamFiles(received)
	if err != nil || len(received) != 3 {
		t.Fatalf("process frame failed: %v", err)
	}
	cfg, launch := launchFixture()
	for _, operation := range []Operation{OperationProvision, OperationVerify, OperationRelease} {
		r := launch.Lease.Request
		proof, err := NewSignedWorkerGrant(GrantScope{Operation: operation, BrokerUID: cfg.BrokerUID, ControllerUID: cfg.ControllerUID,
			WorkspaceID: r.WorkspaceID, AttemptID: r.AttemptID, WorkspaceRoot: r.WorkspaceRoot, Root: r.Root, WorkerUID: r.WorkerUID, WorkerGID: r.WorkerGID}, bytes.Repeat([]byte{0x51}, 32))
		if err != nil {
			t.Fatal(err)
		}
		legacy := HelperProbeRequest{Version: helperWireVersion, Lease: launch.Lease, Grant: proof}
		body, err := json.Marshal(legacy)
		if err != nil {
			t.Fatal(err)
		}
		if err := writeHelperPacket(client, body); err != nil {
			t.Fatal(err)
		}
		got, files, err := readProcessPacket(server, peer)
		closeProcessStreamFiles(files)
		var decoded HelperProbeRequest
		if err != nil || len(files) != 0 || decodeHelperRequest(got, &decoded) != nil || decoded != legacy {
			t.Fatalf("legacy %s packet changed after process frame: %v", operation, err)
		}
	}
}

func TestProcessPacketDescriptorTransfer(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	client, server := helperPacketPair(t)
	defer client.Close()
	defer server.Close()
	peer, err := helperKernelPeer(server)
	if err != nil {
		t.Fatal(err)
	}
	var send, opposite []*os.File
	for i := 0; i < 3; i++ {
		reader, writer, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		send = append(send, writer)
		opposite = append(opposite, reader)
		defer reader.Close()
		defer writer.Close()
	}
	body := []byte("process packet body")
	if err := writeProcessPacket(client, body, send); err != nil {
		t.Fatal(err)
	}
	got, files, err := readProcessPacket(server, peer)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		for _, file := range files {
			file.Close()
		}
	}()
	if !bytes.Equal(got, body) || len(files) != 3 {
		t.Fatalf("unexpected transfer: body=%q descriptors=%d", got, len(files))
	}
	for i, file := range files {
		flags, err := unix.FcntlInt(file.Fd(), unix.F_GETFD, 0)
		if err != nil || flags&unix.FD_CLOEXEC == 0 {
			t.Fatalf("descriptor %d not close-on-exec: flags=%d err=%v", i, flags, err)
		}
		if _, err := file.Write([]byte{byte(i + 1)}); err != nil {
			t.Fatal(err)
		}
		var b [1]byte
		if _, err := opposite[i].Read(b[:]); err != nil || b[0] != byte(i+1) {
			t.Fatalf("transferred descriptor %d cannot write pipe: %v %v", i, b, err)
		}
	}
}

func TestProcessPacketEmptyRightsAndCredentialMismatch(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	client, server := helperPacketPair(t)
	defer client.Close()
	defer server.Close()
	peer, err := helperKernelPeer(server)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeProcessPacket(client, []byte("no rights"), nil); err != nil {
		t.Fatal(err)
	}
	got, files, err := readProcessPacket(server, peer)
	if err != nil || string(got) != "no rights" || len(files) != 0 {
		t.Fatalf("zero-rights packet: %q %d %v", got, len(files), err)
	}
	if err := writeProcessPacket(client, []byte("wrong peer"), nil); err != nil {
		t.Fatal(err)
	}
	wrong := *peer
	wrong.Pid++
	if _, files, err := readProcessPacket(server, &wrong); err == nil || len(files) != 0 {
		t.Fatalf("mismatched credentials accepted: %v", err)
	}
}

func TestProcessPacketRejectsMalformedFrames(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for name, packet := range map[string][]byte{
		"missing header": {1, 2},
		"short body":     {0, 0, 0, 8, 1},
		"extra body":     {0, 0, 0, 0, 1},
		"oversized":      {0, 2, 0, 0},
		"truncated data": bytes.Repeat([]byte{1}, processMaxPacketBytes+6),
	} {
		t.Run(name, func(t *testing.T) {
			client, server := helperPacketPair(t)
			defer client.Close()
			defer server.Close()
			peer, err := helperKernelPeer(server)
			if err != nil {
				t.Fatal(err)
			}
			if _, _, err := client.WriteMsgUnix(packet, nil, nil); err != nil {
				t.Fatal(err)
			}
			if _, files, err := readProcessPacket(server, peer); err == nil || len(files) != 0 {
				t.Fatalf("malformed frame accepted: %v", err)
			}
		})
	}
}

func TestProcessPacketRejectsUnexpectedRights(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	for _, count := range []int{1, 2, 4} {
		t.Run(string(rune('0'+count)), func(t *testing.T) {
			client, server := helperPacketPair(t)
			defer client.Close()
			defer server.Close()
			peer, err := helperKernelPeer(server)
			if err != nil {
				t.Fatal(err)
			}
			var fds []int
			for i := 0; i < count; i++ {
				file, err := os.Open("/dev/null")
				if err != nil {
					t.Fatal(err)
				}
				fds = append(fds, int(file.Fd()))
				defer file.Close()
			}
			packet := make([]byte, 4)
			binary.BigEndian.PutUint32(packet, 0)
			if _, _, err := client.WriteMsgUnix(packet, unix.UnixRights(fds...), nil); err != nil {
				t.Fatal(err)
			}
			if _, received, err := readProcessPacket(server, peer); err == nil || len(received) != 0 {
				t.Fatalf("unexpected rights accepted: %v", err)
			}
		})
	}
}

func TestProcessPacketWriterValidation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	client, server := helperPacketPair(t)
	defer client.Close()
	defer server.Close()
	file, err := os.Open("/dev/null")
	if err != nil {
		t.Fatal(err)
	}
	file.Close()
	for _, tc := range []struct {
		body  []byte
		files []*os.File
	}{
		{body: bytes.Repeat([]byte{'x'}, processMaxPacketBytes+1)},
		{files: []*os.File{nil, nil, nil}},
		{files: []*os.File{file, file, file}},
		{files: []*os.File{file}},
	} {
		if err := writeProcessPacket(client, tc.body, tc.files); err == nil {
			t.Fatal("invalid packet accepted")
		}
	}
}
