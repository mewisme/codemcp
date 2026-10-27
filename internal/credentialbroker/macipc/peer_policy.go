package macipc

type peerProcessSnapshot struct {
	PID                             int
	StartedSec                      int64
	StartedUsec                     int32
	RealUID, SavedUID, EffectiveUID uint32
	RealGID, SavedGID               uint32
	Groups                          [16]uint32
	GroupCount                      int16
}

func trustedPeerProcess(p peerProcessSnapshot, expectedUID, socketGID uint32) bool {
	if p.PID <= 1 || p.StartedSec <= 0 || p.StartedUsec < 0 || p.StartedUsec >= 1000000 ||
		p.RealUID != expectedUID || p.SavedUID != expectedUID || p.EffectiveUID != expectedUID ||
		p.GroupCount < 1 || int(p.GroupCount) > len(p.Groups) ||
		p.RealGID != p.SavedGID || p.RealGID != p.Groups[0] {
		return false
	}
	if expectedUID == 0 && p.RealGID != 0 || expectedUID != 0 && p.RealGID == 0 {
		return false
	}
	if socketGID == 0 {
		return true
	}
	for _, group := range p.Groups[:p.GroupCount] {
		if group == socketGID {
			return true
		}
	}
	return false
}

func samePeerProcess(a, b peerProcessSnapshot) bool {
	return a == b
}
