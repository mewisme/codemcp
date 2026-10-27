package macipc

import "testing"

func fixturePeerProcess() peerProcessSnapshot {
	peer := peerProcessSnapshot{
		PID: 4129, StartedSec: 1710000000, StartedUsec: 123456,
		RealUID: 502, SavedUID: 502, EffectiveUID: 502,
		RealGID: 20, SavedGID: 20, GroupCount: 3,
	}
	peer.Groups[0], peer.Groups[1], peer.Groups[2] = 20, 504, 12
	return peer
}

func TestPeerProcessRequiresStableUnprivilegedController(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	peer := fixturePeerProcess()
	if !trustedPeerProcess(peer, 502, 504) {
		t.Fatal("legitimate controller peer denied")
	}
	mutations := []struct {
		name   string
		change func(*peerProcessSnapshot)
	}{
		{"missing pid", func(p *peerProcessSnapshot) { p.PID = 0 }},
		{"reserved pid", func(p *peerProcessSnapshot) { p.PID = 1 }},
		{"unknown start", func(p *peerProcessSnapshot) { p.StartedSec = 0 }},
		{"invalid microseconds", func(p *peerProcessSnapshot) { p.StartedUsec = 1000000 }},
		{"negative microseconds", func(p *peerProcessSnapshot) { p.StartedUsec = -1 }},
		{"wrong real uid", func(p *peerProcessSnapshot) { p.RealUID = 503 }},
		{"privileged saved uid", func(p *peerProcessSnapshot) { p.SavedUID = 0 }},
		{"wrong effective uid", func(p *peerProcessSnapshot) { p.EffectiveUID = 503 }},
		{"privileged real gid", func(p *peerProcessSnapshot) { p.RealGID = 0 }},
		{"privileged saved gid", func(p *peerProcessSnapshot) { p.SavedGID = 0 }},
		{"different primary group", func(p *peerProcessSnapshot) { p.Groups[0] = 21 }},
		{"no groups", func(p *peerProcessSnapshot) { p.GroupCount = 0 }},
		{"negative group count", func(p *peerProcessSnapshot) { p.GroupCount = -1 }},
		{"oversized group count", func(p *peerProcessSnapshot) { p.GroupCount = 17 }},
		{"missing socket group", func(p *peerProcessSnapshot) { p.Groups[1] = 8 }},
	}
	for _, tc := range mutations {
		t.Run(tc.name, func(t *testing.T) {
			changed := peer
			tc.change(&changed)
			if trustedPeerProcess(changed, 502, 504) {
				t.Fatal("untrusted peer accepted")
			}
		})
	}
	if trustedPeerProcess(peer, 503, 504) || trustedPeerProcess(peer, 0, 0) {
		t.Fatal("wrong role accepted")
	}
}

func TestRootHelperPeerMustHaveRootPrincipal(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	peer := fixturePeerProcess()
	peer.RealUID, peer.SavedUID, peer.EffectiveUID = 0, 0, 0
	peer.RealGID, peer.SavedGID, peer.Groups[0] = 0, 0, 0
	if !trustedPeerProcess(peer, 0, 0) {
		t.Fatal("root launchd helper denied")
	}
	peer.SavedUID = 502
	if trustedPeerProcess(peer, 0, 0) {
		t.Fatal("setuid helper accepted")
	}
	peer.SavedUID = 0
	peer.RealGID, peer.SavedGID, peer.Groups[0] = 20, 20, 20
	if trustedPeerProcess(peer, 0, 0) {
		t.Fatal("root helper with non-wheel group accepted")
	}
}

func TestPeerProcessSnapshotDetectsPIDReuseAndCredentialChange(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	before := fixturePeerProcess()
	if !samePeerProcess(before, before) {
		t.Fatal("unchanged peer rejected")
	}
	for _, change := range []func(*peerProcessSnapshot){
		func(p *peerProcessSnapshot) { p.PID++ },
		func(p *peerProcessSnapshot) { p.StartedSec++ },
		func(p *peerProcessSnapshot) { p.StartedUsec++ },
		func(p *peerProcessSnapshot) { p.RealUID++ },
		func(p *peerProcessSnapshot) { p.SavedUID++ },
		func(p *peerProcessSnapshot) { p.EffectiveUID++ },
		func(p *peerProcessSnapshot) { p.RealGID++ },
		func(p *peerProcessSnapshot) { p.SavedGID++ },
		func(p *peerProcessSnapshot) { p.Groups[2]++ },
		func(p *peerProcessSnapshot) { p.GroupCount-- },
	} {
		after := before
		change(&after)
		if samePeerProcess(before, after) {
			t.Fatal("changed peer snapshot accepted")
		}
	}
}
