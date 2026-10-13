//go:build windows

// Isolated Windows Window Station feasibility probe. This test-only program
// NEVER opens the user's clipboard. It creates a distinct noninteractive
// station/desktop, launches a child there, then verifies the child's identities.
// On any failure it exits without trying WinSta0 or a generic fallback.
package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	stationRights = 0x037f
	desktopRights = 0x01ff
	createOnly    = 1
	uoiName       = 2
	desktopName   = "CMClipboardProbe"
	timeoutMillis = 12000
)

var (
	user32           = windows.NewLazySystemDLL("user32.dll")
	createStation    = user32.NewProc("CreateWindowStationW")
	getStation       = user32.NewProc("GetProcessWindowStation")
	setStation       = user32.NewProc("SetProcessWindowStation")
	closeStation     = user32.NewProc("CloseWindowStation")
	createDesktop    = user32.NewProc("CreateDesktopW")
	closeDesktop     = user32.NewProc("CloseDesktop")
	getThreadDesktop = user32.NewProc("GetThreadDesktop")
	getObjectInfo    = user32.NewProc("GetUserObjectInformationW")
)

type result struct {
	Isolated bool `json:"isolated"`
	Desktop  bool `json:"desktop"`
}

func objectName(h uintptr) (string, error) {
	buf := make([]uint16, 512)
	var size uint32
	ok, _, err := getObjectInfo.Call(h, uoiName, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)*2), uintptr(unsafe.Pointer(&size)))
	if ok == 0 {
		return "", fmt.Errorf("query Windows desktop/station name: %w", err)
	}
	name := syscall.UTF16ToString(buf)
	if name == "" {
		return "", errors.New("empty station/desktop name")
	}
	return name, nil
}

func requireIsolatedStation(h uintptr, expected string) error {
	if h == 0 || expected == "" {
		return errors.New("missing station")
	}
	name, err := objectName(h)
	if err != nil {
		return err
	}
	if strings.EqualFold(name, "WinSta0") ||
		strings.EqualFold(expected, "WinSta0") ||
		!strings.EqualFold(name, expected) {
		return errors.New("window station identity mismatch or interactive station")
	}
	return nil
}

func runWorker(expectedStation, expectedDesktop, output string) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	station, _, _ := getStation.Call()
	if err := requireIsolatedStation(station, expectedStation); err != nil {
		return err
	}
	threadDesktop, _, _ := getThreadDesktop.Call(uintptr(windows.GetCurrentThreadId()))
	name, err := objectName(threadDesktop)
	if err != nil || name != expectedDesktop || name != desktopName {
		return errors.New("child desktop identity mismatch")
	}
	data, _ := json.Marshal(result{Isolated: true, Desktop: true})
	return os.WriteFile(output, data, 0600)
}

func runController() (result, error) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	var empty result
	initial, _, _ := getStation.Call()
	if initial == 0 {
		return empty, errors.New("initial station unavailable")
	}
	station, _, err := createStation.Call(0, createOnly, stationRights, 0)
	if station == 0 {
		// An auto-named station already exists in this logon session. Never
		// reuse it: it may share a clipboard with another running process.
		// The random named fallback succeeds only when Windows authorizes
		// this account to create a genuinely new Station.
		nonce := make([]byte, 16)
		if _, cryptoErr := rand.Read(nonce); cryptoErr != nil {
			return empty, cryptoErr
		}
		uniqueName, _ := windows.UTF16PtrFromString("CodeMCPProbe-" + hex.EncodeToString(nonce))
		station, _, err = createStation.Call(uintptr(unsafe.Pointer(uniqueName)), createOnly, stationRights, 0)
		if station == 0 {
			return empty, fmt.Errorf("fresh isolated station not permitted: %w", err)
		}
	}
	defer closeStation.Call(station)
	name, err := objectName(station)
	if err != nil {
		return empty, err
	}
	if err = requireIsolatedStation(station, name); err != nil {
		return empty, err
	}

	changed, _, err := setStation.Call(station)
	if changed == 0 {
		return empty, fmt.Errorf("temporary station switch: %w", err)
	}
	desktopNamePtr, _ := windows.UTF16PtrFromString(desktopName)
	desktop, _, createErr := createDesktop.Call(uintptr(unsafe.Pointer(desktopNamePtr)), 0, 0, 0, desktopRights, 0)
	restored, _, restoreErr := setStation.Call(initial)
	if restored == 0 {
		return empty, fmt.Errorf("restore original station: %w", restoreErr)
	}
	if desktop == 0 {
		return empty, fmt.Errorf("create isolated desktop: %w", createErr)
	}
	defer closeDesktop.Call(desktop)
	actualDesktop, err := objectName(desktop)
	if err != nil || actualDesktop != desktopName {
		return empty, errors.New("new desktop mismatch")
	}

	executable, err := os.Executable()
	if err != nil {
		return empty, err
	}
	output := filepath.Join(filepath.Dir(executable), "station-identity-result.json")
	_ = os.Remove(output)
	defer os.Remove(output)
	app, _ := windows.UTF16PtrFromString(executable)
	command, _ := windows.UTF16PtrFromString(fmt.Sprintf("%q child %q %q %q", executable, name, desktopName, output))
	assigned, _ := windows.UTF16PtrFromString(name + `\` + desktopName)
	start := windows.StartupInfo{Cb: uint32(unsafe.Sizeof(windows.StartupInfo{})), Desktop: assigned}
	var child windows.ProcessInformation
	if err := windows.CreateProcess(app, command, nil, nil, false, windows.CREATE_NO_WINDOW, nil, nil, &start, &child); err != nil {
		return empty, fmt.Errorf("spawn isolated child: %w", err)
	}
	defer windows.CloseHandle(child.Process)
	defer windows.CloseHandle(child.Thread)
	wait, err := windows.WaitForSingleObject(child.Process, timeoutMillis)
	if err != nil || wait != 0 {
		_ = windows.TerminateProcess(child.Process, 3)
		return empty, errors.New("isolated worker timeout/failure")
	}
	bytes, err := os.ReadFile(output)
	if err != nil {
		return empty, fmt.Errorf("read worker confirmation: %w", err)
	}
	if len(bytes) > 512 {
		return empty, errors.New("oversized confirmation")
	}
	var proof result
	if err := json.Unmarshal(bytes, &proof); err != nil {
		return empty, err
	}
	if !proof.Isolated || !proof.Desktop {
		return empty, errors.New("worker verification failed")
	}
	return proof, nil
}

func main() {
	if len(os.Args) == 5 && os.Args[1] == "child" {
		if err := runWorker(os.Args[2], os.Args[3], os.Args[4]); err != nil {
			os.Exit(3)
		}
		return
	}
	if len(os.Args) != 2 || os.Args[1] != "verify" {
		fmt.Println(`{"status":"usage_error"}`)
		os.Exit(2)
	}
	proof, err := runController()
	if err != nil {
		fmt.Printf("{\"status\":\"unsupported\",\"reason\":%q}\n", err.Error())
		return
	}
	b, _ := json.Marshal(proof)
	fmt.Printf(`{"status":"verified","result":%s}\n`, b)
}
