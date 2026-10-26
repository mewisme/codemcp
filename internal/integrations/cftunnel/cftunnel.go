package cftunnel

import (
	"context"
	"errors"
	"runtime"
	"runtime/debug"
)

const Module = "go.mewis.me/cf-tunnel"

type Source string

const (
	SourceLinked      Source = "linked"
	SourceSystem      Source = "system"
	SourceManaged     Source = "managed"
	SourceUnavailable Source = "unavailable"
)

type Status struct {
	Platform              string `json:"platform"`
	Source                Source `json:"source"`
	Path                  string `json:"path,omitempty"`
	Version               string `json:"version,omitempty"`
	Verified              bool   `json:"verified"`
	ManagedSupported      bool   `json:"managed_supported"`
	ManagedInstalled      bool   `json:"managed_installed"`
	Consumer              string `json:"consumer"`
	CloudflareQuickURL    string `json:"cloudflare_quick_url,omitempty"`
	CloudflareManagedID   string `json:"cloudflare_managed_id,omitempty"`
	CloudflareManagedHost string `json:"cloudflare_managed_host,omitempty"`
}
type ProbeResult struct {
	Status  Status `json:"status"`
	Version string `json:"version,omitempty"`
}
type InstallResult struct {
	Status           Status `json:"status"`
	Path             string `json:"path,omitempty"`
	Version          string `json:"version,omitempty"`
	Installed        bool   `json:"installed"`
	AlreadyInstalled bool   `json:"already_installed"`
}
type RemoveResult struct {
	Status  Status `json:"status"`
	Removed bool   `json:"removed"`
}
type Options struct{}
type Manager struct{}

func New(Options) *Manager { return &Manager{} }
func linkedVersion() (string, bool) {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return "", false
	}
	if info.Main.Path == Module {
		return info.Main.Version, true
	}
	for _, dep := range info.Deps {
		if dep.Path == Module {
			if dep.Replace != nil {
				return dep.Replace.Version, true
			}
			return dep.Version, true
		}
	}
	return "", false
}
func (m *Manager) Status() (Status, error) {
	status := Status{Platform: runtime.GOOS + "/" + runtime.GOARCH, Source: SourceUnavailable, Consumer: "Telegram Logs Mini App"}
	if m == nil {
		return status, nil
	}
	if version, ok := linkedVersion(); ok {
		status.Source, status.Version, status.Verified = SourceLinked, version, true
	}
	return status, nil
}
func (m *Manager) Probe(ctx context.Context) (ProbeResult, error) {
	if ctx != nil && ctx.Err() != nil {
		return ProbeResult{}, ctx.Err()
	}
	status, err := m.Status()
	if err != nil {
		return ProbeResult{Status: status}, err
	}
	if !status.Verified {
		return ProbeResult{Status: status}, errors.New("cf-tunnel Go module is not linked into this build")
	}
	return ProbeResult{Status: status, Version: status.Version}, nil
}

var ErrLinkedLibrary = errors.New("cf-tunnel is a linked Go library; install, update, remove and executable lookup are unavailable")

func (m *Manager) Install(context.Context) (InstallResult, error) {
	return InstallResult{}, ErrLinkedLibrary
}
func (m *Manager) Update(context.Context) (InstallResult, error) {
	return InstallResult{}, ErrLinkedLibrary
}
func (m *Manager) Remove() (RemoveResult, error) { return RemoveResult{}, ErrLinkedLibrary }
func (m *Manager) ResolvePath() (string, error)  { return "", ErrLinkedLibrary }
