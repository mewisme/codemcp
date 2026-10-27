package worker

const (
	LinuxBrokerPolicyVersion  = 1
	LinuxBrokerPolicyMaxBytes = 16 << 10
	LinuxBrokerPolicyPath     = "/etc/codemcp/credential-broker/service.json"
)

type LinuxBrokerPolicy struct {
	Version       int                      `json:"version"`
	Socket        string                   `json:"socket"`
	BrokerUID     uint32                   `json:"broker_uid"`
	ControllerUID uint32                   `json:"controller_uid"`
	SocketGID     uint32                   `json:"socket_gid"`
	Worker        *LinuxBrokerWorkerPolicy `json:"worker,omitempty"`
}

type LinuxBrokerWorkerPolicy struct {
	Config       Config `json:"config"`
	GrantKeyFile string `json:"grant_key_file"`
	NonceDir     string `json:"nonce_dir"`
	HelperSocket string `json:"helper_socket"`
	SupervisorID string `json:"supervisor_id,omitempty"`
}
