package macipc

const (
	posixKindMask = 0170000
	posixDir      = 0040000
	posixFile     = 0100000
)

func trustedReplayParent(uid uint32, mode uint32) bool {
	return uid == 0 && mode&posixKindMask == posixDir && mode&0022 == 0
}

func trustedReplayDirectory(uid uint32, mode uint32) bool {
	return trustedReplayParent(uid, mode) && mode&07777 == 0700
}

func trustedReplayFile(uid uint32, mode uint32, nlink uint64, size int64) bool {
	return uid == 0 && mode&posixKindMask == posixFile && mode&07777 == 0600 && nlink == 1 && size == 0
}

func trustedSocketParent(uid, gid, mode, socketGID uint32) bool {
	return uid == 0 && gid == socketGID && mode&posixKindMask == posixDir && mode&07777 == 0710
}
