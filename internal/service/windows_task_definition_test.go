package service

import (
	"encoding/binary"
	"regexp"
	"strings"
	"testing"
	"unicode/utf16"
)

const windowsTaskFixture = `<?xml version="1.0"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>CodeMCP managed runtime</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>PC\Mew</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>PC\Mew</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>5</Count></RestartOnFailure>
    <Hidden>true</Hidden><Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec><Command>C:\Windows\System32\wscript.exe</Command><Arguments>//B //NoLogo C:\Users\Mew\.cm\.service-launcher-cm-user-test.vbs</Arguments><WorkingDirectory>C:\Users\Mew</WorkingDirectory></Exec></Actions>
</Task>`

const windowsTaskFixtureSID = "S-1-5-21-123456789-234567891-345678912-1001"

func TestWindowsTaskDefinitionAcceptsFormattedExports(t *testing.T) {
	exported := strings.Replace(windowsTaskFixture, `version="1.4"`, `version="1.2"`, 1)
	exported = strings.Replace(exported, `<RegistrationInfo>`, `<RegistrationInfo>
    <Date>2026-10-24T12:00:00</Date><Author>PC\Mew</Author><URI>\cm-user-test</URI>`, 1)
	exported = strings.Replace(exported, `<Settings>`, `<Settings>
    <DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>
    <AllowHardTerminate>true</AllowHardTerminate>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <Priority>7</Priority>
    <IdleSettings><StopOnIdleEnd>true</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>`, 1)
	exported = strings.Replace(exported, `<LogonTrigger>`, `<LogonTrigger><Delay>PT0M</Delay>`, 1)
	exported = strings.Replace(exported, `<UserId>PC\Mew</UserId>`, `<UserId>`+windowsTaskFixtureSID+`</UserId>`, 2)
	exported = strings.Replace(exported, `<Hidden>true</Hidden><Enabled>true</Enabled>`, `<Enabled>true</Enabled>
    <!-- scheduler formatting -->
    <Hidden>true</Hidden>`, 1)
	if !windowsTaskDefinitionMatches(exported, windowsTaskFixture, windowsTaskFixtureSID) {
		t.Fatal("equivalent scheduler export must match")
	}
	if windowsTaskDefinitionMatches(exported, windowsTaskFixture, "S-1-5-18") {
		t.Fatal("unexpected principal SID accepted")
	}

	prefixTags := regexp.MustCompile(`<(/?)([A-Za-z])`)
	prefixed := prefixTags.ReplaceAllString(windowsTaskFixture, "<${1}task:${2}")
	prefixed = strings.Replace(prefixed, `xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"`, `xmlns:task="http://schemas.microsoft.com/windows/2004/02/mit/task"`, 1)
	if !windowsTaskDefinitionMatches(prefixed, windowsTaskFixture, "") {
		t.Fatal("equivalent namespace-prefixed XML must match")
	}

	withoutDefaults := strings.Replace(windowsTaskFixture, `<Hidden>true</Hidden><Enabled>true</Enabled>`, `<Hidden>true</Hidden>`, 1)
	withoutDefaults = strings.Replace(withoutDefaults, `<Enabled>true</Enabled><UserId>`, `<UserId>`, 1)
	if !windowsTaskDefinitionMatches(withoutDefaults, windowsTaskFixture, "") {
		t.Fatal("omitted XML-schema default Enabled=true must match")
	}
}

func TestWindowsTaskDefinitionSchedulerDefaultsFailClosed(t *testing.T) {
	exported := strings.Replace(windowsTaskFixture, `<Settings>`, `<Settings><DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>`, 1)
	exported = strings.Replace(exported, `<LogonTrigger>`, `<LogonTrigger><Delay>PT0M</Delay>`, 1)
	if !windowsTaskDefinitionMatches(exported, windowsTaskFixture, windowsTaskFixtureSID) {
		t.Fatal("valid scheduler defaults must match")
	}

	cases := []struct {
		name string
		from string
		to   string
	}{
		{"nondefault delete expiry", `<DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>`, `<DeleteExpiredTaskAfter>PT1S</DeleteExpiredTaskAfter>`},
		{"nondefault logon delay", `<Delay>PT0M</Delay>`, `<Delay>PT1M</Delay>`},
		{"duplicate delete expiry", `<DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>`, `<DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter><DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>`},
		{"duplicate logon delay", `<Delay>PT0M</Delay>`, `<Delay>PT0M</Delay><Delay>PT0M</Delay>`},
		{"delete expiry under logon trigger", `<LogonTrigger>`, `<LogonTrigger><DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>`},
		{"logon delay under settings", `<Settings>`, `<Settings><Delay>PT0M</Delay>`},
		{"delete expiry attributes", `<DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>`, `<DeleteExpiredTaskAfter unexpected="true">PT0S</DeleteExpiredTaskAfter>`},
		{"logon delay attributes", `<Delay>PT0M</Delay>`, `<Delay unexpected="true">PT0M</Delay>`},
		{"delete expiry nested element", `<DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>`, `<DeleteExpiredTaskAfter><Value>PT0S</Value></DeleteExpiredTaskAfter>`},
		{"logon delay nested element", `<Delay>PT0M</Delay>`, `<Delay><Value>PT0M</Value></Delay>`},
		{"delete expiry namespace", `<DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>`, `<DeleteExpiredTaskAfter xmlns="urn:unexpected">PT0S</DeleteExpiredTaskAfter>`},
		{"logon delay namespace", `<Delay>PT0M</Delay>`, `<Delay xmlns="urn:unexpected">PT0M</Delay>`},
		{"empty delete expiry", `<DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter>`, `<DeleteExpiredTaskAfter/>`},
		{"empty logon delay", `<Delay>PT0M</Delay>`, `<Delay/>`},
		{"principal sid", `<Principal id="Author"><UserId>PC\Mew</UserId>`, `<Principal id="Author"><UserId>S-1-5-18</UserId>`},
		{"run level", `<RunLevel>LeastPrivilege</RunLevel>`, `<RunLevel>HighestAvailable</RunLevel>`},
		{"working directory", `<WorkingDirectory>C:\Users\Mew</WorkingDirectory>`, `<WorkingDirectory>C:\Windows\System32</WorkingDirectory>`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if !strings.Contains(exported, tc.from) {
				t.Fatalf("fixture does not contain %q", tc.from)
			}
			tampered := strings.Replace(exported, tc.from, tc.to, 1)
			if windowsTaskDefinitionMatches(tampered, windowsTaskFixture, windowsTaskFixtureSID) {
				t.Fatalf("accepted %s", tc.name)
			}
		})
	}
}

func TestWindowsTaskDefinitionRejectsAlteredSecurityOrExecution(t *testing.T) {
	cases := []struct {
		name string
		from string
		to   string
	}{
		{"principal identity", `<Principal id="Author"><UserId>PC\Mew</UserId>`, `<Principal id="Author"><UserId>OTHER\Admin</UserId>`},
		{"principal sid", `<Principal id="Author"><UserId>PC\Mew</UserId>`, `<Principal id="Author"><UserId>S-1-5-18</UserId>`},
		{"logon trigger identity", `<Enabled>true</Enabled><UserId>PC\Mew</UserId>`, `<Enabled>true</Enabled><UserId>OTHER\Admin</UserId>`},
		{"logon type", `<LogonType>InteractiveToken</LogonType>`, `<LogonType>Password</LogonType>`},
		{"run level", `<RunLevel>LeastPrivilege</RunLevel>`, `<RunLevel>HighestAvailable</RunLevel>`},
		{"principal context", `<Principal id="Author">`, `<Principal id="Admin">`},
		{"action context", `<Actions Context="Author">`, `<Actions Context="Admin">`},
		{"working directory", `<WorkingDirectory>C:\Users\Mew</WorkingDirectory>`, `<WorkingDirectory>C:\Windows\System32</WorkingDirectory>`},
		{"command", `<Command>C:\Windows\System32\wscript.exe</Command>`, `<Command>C:\Windows\System32\cmd.exe</Command>`},
		{"arguments", `<Arguments>//B //NoLogo C:\Users\Mew\.cm\.service-launcher-cm-user-test.vbs</Arguments>`, `<Arguments>//B //NoLogo C:\Users\Mew\malicious.vbs</Arguments>`},
		{"trigger disabled", `<LogonTrigger><Enabled>true</Enabled>`, `<LogonTrigger><Enabled>false</Enabled>`},
		{"trigger replaced", `<LogonTrigger>`, `<BootTrigger>`},
		{"extra trigger", `</Triggers>`, `<BootTrigger><Enabled>true</Enabled></BootTrigger></Triggers>`},
		{"extra action", `</Actions>`, `<Exec><Command>cmd.exe</Command></Exec></Actions>`},
		{"extra principal", `</Principals>`, `<Principal id="Intruder"><UserId>S-1-5-18</UserId></Principal></Principals>`},
		{"restart count", `<Count>5</Count>`, `<Count>0</Count>`},
		{"restart interval", `<Interval>PT1M</Interval>`, `<Interval>PT5M</Interval>`},
		{"restart removed", `<RestartOnFailure><Interval>PT1M</Interval><Count>5</Count></RestartOnFailure>`, ""},
		{"execution limit", `<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>`, `<ExecutionTimeLimit>PT72H</ExecutionTimeLimit>`},
		{"hidden", `<Hidden>true</Hidden>`, `<Hidden>false</Hidden>`},
		{"settings disabled", `<Hidden>true</Hidden><Enabled>true</Enabled>`, `<Hidden>true</Hidden><Enabled>false</Enabled>`},
		{"multiple instances", `<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`, `<MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>`},
		{"battery policy", `<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`, `<StopIfGoingOnBatteries>true</StopIfGoingOnBatteries>`},
		{"unexpected setting", `<Settings>`, `<Settings><UseUnifiedSchedulingEngine>false</UseUnifiedSchedulingEngine>`},
		{"changed optional setting", `<Settings>`, `<Settings><RunOnlyIfNetworkAvailable>true</RunOnlyIfNetworkAvailable>`},
		{"duplicate hidden", `<Hidden>true</Hidden>`, `<Hidden>true</Hidden><Hidden>true</Hidden>`},
		{"untrusted namespace", `<RunLevel>LeastPrivilege</RunLevel>`, `<RunLevel xmlns="https://example.test">LeastPrivilege</RunLevel>`},
		{"missing working directory", `<WorkingDirectory>C:\Users\Mew</WorkingDirectory>`, ""},
		{"elevated runlevel", `<RunLevel>LeastPrivilege</RunLevel>`, `<RunLevel>HighestAvailable</RunLevel>`},
		{"settings metadata", `<Settings>`, `<Settings><Untrusted>anything</Untrusted>`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if !strings.Contains(windowsTaskFixture, tc.from) {
				t.Fatalf("fixture does not contain %q", tc.from)
			}
			tampered := strings.Replace(windowsTaskFixture, tc.from, tc.to, 1)
			if windowsTaskDefinitionMatches(tampered, windowsTaskFixture, windowsTaskFixtureSID) {
				t.Fatalf("accepted modified %s", tc.name)
			}
		})
	}
}

func TestWindowsTaskDefinitionRejectsMalformedAndSpoofedXML(t *testing.T) {
	emptyAccount := strings.ReplaceAll(windowsTaskFixture, `<UserId>PC\Mew</UserId>`, `<UserId></UserId>`)
	emptyDirectory := strings.Replace(windowsTaskFixture, `<WorkingDirectory>C:\Users\Mew</WorkingDirectory>`, `<WorkingDirectory></WorkingDirectory>`, 1)
	cases := []string{
		"",
		"<Task></Task>",
		strings.Replace(windowsTaskFixture, `xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"`, "", 1),
		strings.Replace(windowsTaskFixture, `xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"`, `xmlns="https://example.test/task"`, 1),
		strings.Replace(windowsTaskFixture, `version="1.4"`, `version="1.0"`, 1),
		strings.Replace(windowsTaskFixture, "</Task>", "</Task><Task/>", 1),
		strings.Replace(windowsTaskFixture, "<Task ", `<!DOCTYPE Task [<!ENTITY admin "SYSTEM">]><Task `, 1),
		strings.Replace(windowsTaskFixture, "<Settings>", `<Settings><Hidden>true</Hidden>`, 1),
		strings.Replace(windowsTaskFixture, "</Actions>", `<ComHandler><ClassId>evil</ClassId></ComHandler></Actions>`, 1),
		emptyAccount,
		emptyDirectory,
		strings.Repeat(" ", 256*1024+1),
	}
	for i, xml := range cases {
		if windowsTaskDefinitionMatches(xml, windowsTaskFixture, "") {
			t.Errorf("accepted invalid XML fixture %d", i)
		}
	}
	if windowsTaskDefinitionMatches(emptyAccount, emptyAccount, windowsTaskFixtureSID) ||
		windowsTaskDefinitionMatches(emptyDirectory, emptyDirectory, windowsTaskFixtureSID) {
		t.Fatal("incomplete generated task definition accepted")
	}
}

func TestWindowsTaskDefinitionAcceptsUTF16SchedulerOutput(t *testing.T) {
	source := strings.Replace(windowsTaskFixture, `version="1.0"?>`, `version="1.0" encoding="UTF-16"?>`, 1)
	units := utf16.Encode([]rune(source))
	bytes := make([]byte, 2+len(units)*2)
	bytes[0], bytes[1] = 0xff, 0xfe
	for i, value := range units {
		binary.LittleEndian.PutUint16(bytes[2+i*2:], value)
	}
	if !windowsTaskDefinitionMatches(string(bytes), windowsTaskFixture, "") {
		t.Fatal("UTF-16LE task XML not accepted")
	}
}
