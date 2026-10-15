package backgrounddelivery

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	shellruntime "go.mewis.me/codemcp/internal/runtime/shell"
	"go.mewis.me/codemcp/internal/sequence"
	"go.mewis.me/codemcp/internal/workspace"
)

func TestTerminalSubscriberAutomaticallyRetriesTransientWriteFailure(t *testing.T) {
	path := filepath.Join(t.TempDir(), "deliveries.json")
	broker, err := NewPersistent(nil, path)
	if err != nil {
		t.Fatal(err)
	}
	defer broker.Close()
	registration := durableRegistration("proc_auto_retry")
	if !broker.RegisterStart(registration) {
		t.Fatal("durable registration was rejected")
	}
	watch := broker.SubscribeDetailed()
	defer watch.Close()
	write := broker.persistWrite
	var writes atomic.Int32
	broker.persistWrite = func(path string, data []byte, perm os.FileMode) error {
		if writes.Add(1) <= 2 {
			return errors.New("injected transient persistence failure")
		}
		return write(path, data, perm)
	}
	sub := &shellruntime.BackgroundWorkTerminalSubscription{
		Events:   make(chan shellruntime.BackgroundWorkTerminalEvent, 2),
		Overflow: make(chan sequence.Overflow, 1),
	}
	broker.wg.Add(1)
	go func() {
		defer broker.wg.Done()
		broker.consume(sub, nil)
	}()
	sub.Events <- durableTerminal(registration)
	deadline := time.After(3 * time.Second)
	select {
	case published := <-watch.Events:
		if published.ProcessID != registration.ProcessID || published.State != DeliveryPending {
			t.Fatalf("unexpected retry delivery: %#v", published)
		}
	case <-deadline:
		t.Fatal("terminal subscriber did not retry failed disk writes")
	}
	if diagnostics := broker.Diagnostics(); diagnostics.PersistenceFailures != 2 ||
		diagnostics.TerminalRetryPending != 0 || diagnostics.TerminalRetryAttempts < 2 {
		t.Fatalf("retry lifecycle diagnostics not reconciled: %#v", diagnostics)
	}
	broker.Close()
	restarted, err := NewPersistent(nil, path)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
	values, err := restarted.List(registration.WorkspaceID, registration.Owner)
	if err != nil || len(values) != 1 || values[0].State != DeliveryPending {
		t.Fatalf("delivery retry did not persist across restart: %#v err=%v", values, err)
	}
}

func TestTerminalSubscriberResubscribesAfterSourceOverflow(t *testing.T) {
	processes := shellruntime.NewProcessManager(nil, nil)
	broker := New(processes)
	defer broker.Close()
	old := broker.sub
	if old == nil {
		t.Fatal("missing source terminal subscriber")
	}
	old.Overflow <- sequence.Overflow{DroppedSequence: 1, LatestSequence: 4}
	var replacement *shellruntime.BackgroundWorkTerminalSubscription
	deadline := time.After(2 * time.Second)
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for replacement == nil {
		select {
		case <-deadline:
			t.Fatal("terminal subscriber did not recover source overflow")
		case <-ticker.C:
			broker.mu.Lock()
			if broker.sub != old {
				replacement = broker.sub
			}
			broker.mu.Unlock()
		}
	}
	deadline = time.After(2 * time.Second)
	// Fence the resubscription callback's reconciliation before registering
	// a new process: an old-generation, already-finished process must not be
	// mistaken for the new registration while the recovery pass is running.
	replacement.Events <- shellruntime.BackgroundWorkTerminalEvent{
		WorkspaceID: "ws_source", ProcessID: "proc_resubscribe_barrier",
		Status: shellruntime.ExecutionStatusSuccess,
	}
	for {
		broker.mu.Lock()
		_, observed := broker.recent["proc_resubscribe_barrier"]
		broker.mu.Unlock()
		if observed {
			break
		}
		select {
		case <-deadline:
			t.Fatal("resubscribed consumer did not drain terminal barrier")
		case <-ticker.C:
		}
	}
	registration := durableRegistration("proc_after_resubscribe")
	if !broker.RegisterStart(registration) {
		t.Fatal("replacement subscriber failed to register process")
	}
	replacement.Events <- durableTerminal(registration)
	deadline = time.After(2 * time.Second)
	for {
		values, err := broker.List(registration.WorkspaceID, registration.Owner)
		if err != nil {
			t.Fatal(err)
		}
		if len(values) == 1 {
			if values[0].State != DeliveryPending || values[0].ProcessID != registration.ProcessID {
				t.Fatalf("wrong recovered terminal: %#v", values[0])
			}
			break
		}
		select {
		case <-deadline:
			t.Fatal("replacement subscriber did not receive new terminals")
		case <-ticker.C:
		}
	}
	if diagnostics := broker.Diagnostics(); diagnostics.TerminalSourceOverflows != 1 {
		t.Fatalf("source overflow diagnostics=%#v", diagnostics)
	}
}

func durableRegistration(process string) Registration {
	return Registration{
		WorkspaceID: "ws_owner", ProcessID: process, ExecutionID: "exec_" + process,
		TaskID: "task_" + process, CallID: "call_" + process,
		Owner: Owner{ID: "owner-secret-digest", Generation: "owner-generation-1"},
	}
}

func durableTerminal(registration Registration) shellruntime.BackgroundWorkTerminalEvent {
	return shellruntime.BackgroundWorkTerminalEvent{
		WorkspaceID: registration.WorkspaceID, ProcessID: registration.ProcessID,
		ExecutionID: registration.ExecutionID, Status: shellruntime.ExecutionStatusSuccess,
		Reason: shellruntime.BackgroundTerminalExit, FinishedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}
}

func TestRegistrationPersistsAcrossRestartAndRetainsExactOwnerCorrelation(t *testing.T) {
	path := filepath.Join(t.TempDir(), "delivery.json")
	first, err := NewPersistent(nil, path)
	if err != nil {
		t.Fatal(err)
	}
	registration := durableRegistration("proc_running")
	if !first.RegisterStart(registration) {
		t.Fatal("initial registration was not persisted")
	}
	if !first.AttachTask(registration.ProcessID, "task_late") {
		t.Fatal("late task was not persisted")
	}
	first.Close()

	second, err := NewPersistent(nil, path)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	if saved, exists := second.registrations[registration.ProcessID]; !exists ||
		saved.Owner != registration.Owner || saved.WorkspaceID != registration.WorkspaceID ||
		saved.TaskID != "task_late" || saved.CallID != registration.CallID {
		t.Fatalf("in-flight registration lost across restart: %#v", saved)
	}
	otherOwner := registration
	otherOwner.Owner.Generation = "owner-generation-2"
	if second.RegisterStart(otherOwner) {
		t.Fatal("replacement conversation generation stole persisted process registration")
	}
	if err := second.ApplyTerminal(durableTerminal(registration)); err != nil {
		t.Fatal(err)
	}
	deliveries, err := second.List(registration.WorkspaceID, registration.Owner)
	if err != nil || len(deliveries) != 1 || deliveries[0].TaskID != "task_late" {
		t.Fatalf("recovered delivery lost task/owner correlation: %#v err=%v", deliveries, err)
	}
	if others, err := second.List(registration.WorkspaceID, otherOwner.Owner); err != nil || len(others) != 0 {
		t.Fatalf("stale generation gained delivery: %#v err=%v", others, err)
	}
	if _, exists := second.registrations[registration.ProcessID]; exists {
		t.Fatal("terminal process retained an in-flight registration")
	}
	second.Close()
	third, err := NewPersistent(nil, path)
	if err != nil {
		t.Fatal(err)
	}
	defer third.Close()
	if _, exists := third.registrations[registration.ProcessID]; exists {
		t.Fatal("finished registration resurrected on a later restart")
	}
	deliveries, err = third.List(registration.WorkspaceID, registration.Owner)
	if err != nil || len(deliveries) != 1 {
		t.Fatalf("durable terminal state missing after second restart: %#v err=%v", deliveries, err)
	}
	if third.RegisterStart(otherOwner) {
		t.Fatal("unrelated owner rebound an already delivered process")
	}
}

func TestRegistrationAndTaskPersistFailuresRollBackMemory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "delivery.json")
	broker, err := NewPersistent(nil, path)
	if err != nil {
		t.Fatal(err)
	}
	defer broker.Close()
	registration := durableRegistration("proc_fail_write")
	realWrite := broker.persistWrite
	broker.persistWrite = func(string, []byte, os.FileMode) error {
		return errors.New("injected durable registration write failure")
	}
	if broker.RegisterStart(registration) {
		t.Fatal("registration was acknowledged before its write committed")
	}
	if _, exists := broker.registrations[registration.ProcessID]; exists {
		t.Fatal("failed registration mutated in-memory state")
	}
	broker.persistWrite = realWrite
	if !broker.RegisterStart(registration) {
		t.Fatal("registration could not retry after write error")
	}
	broker.persistWrite = func(string, []byte, os.FileMode) error {
		return errors.New("injected late task write failure")
	}
	if broker.AttachTask(registration.ProcessID, "task_new") {
		t.Fatal("task correlation was acknowledged before durable write")
	}
	if broker.registrations[registration.ProcessID].TaskID != registration.TaskID {
		t.Fatal("failed task update changed registration in memory")
	}
	broker.persistWrite = realWrite
	if !broker.AttachTask(registration.ProcessID, "task_new") {
		t.Fatal("late task update could not retry")
	}
	loaded, err := NewPersistent(nil, path)
	if err != nil {
		t.Fatal(err)
	}
	defer loaded.Close()
	if got := loaded.registrations[registration.ProcessID].TaskID; got != "task_new" {
		t.Fatalf("late task was not saved durably: %q", got)
	}
}

func TestRecoveredMissingRuntimeProcessBecomesInterruptedNotSuccess(t *testing.T) {
	root := t.TempDir()
	workspaces := workspace.NewManager(filepath.Join(root, "workspaces.json"))
	item, err := workspaces.Register(root)
	if err != nil {
		t.Fatal(err)
	}
	registration := durableRegistration("proc_no_longer_known")
	registration.WorkspaceID = item.ID
	storePath := filepath.Join(t.TempDir(), "delivery.json")
	first, err := NewPersistent(nil, storePath)
	if err != nil {
		t.Fatal(err)
	}
	if !first.RegisterStart(registration) {
		t.Fatal("registration missing")
	}
	first.Close()

	// A newly started ProcessManager has no authority to assert the outcome
	// of a process from the previous runtime. Keep the original owner, and
	// record an explicit interrupted terminal rather than fabricate success.
	processes := shellruntime.NewProcessManager(workspaces, nil)
	second, err := NewPersistent(processes, storePath)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	list, err := second.List(item.ID, registration.Owner)
	if err != nil || len(list) != 1 {
		t.Fatalf("reconciled deliveries=%#v err=%v", list, err)
	}
	if list[0].Status != shellruntime.ExecutionStatusInterrupted ||
		list[0].Reason != shellruntime.BackgroundTerminalShutdown ||
		list[0].ExecutionID != registration.ExecutionID {
		t.Fatalf("missing process was misreported: %#v", list[0])
	}
	second.Close()
	third, err := NewPersistent(nil, storePath)
	if err != nil {
		t.Fatal(err)
	}
	defer third.Close()
	list, err = third.List(item.ID, registration.Owner)
	if err != nil || len(list) != 1 || list[0].ID == "" || list[0].Status != shellruntime.ExecutionStatusInterrupted {
		t.Fatalf("interrupted terminal was not persisted: %#v %v", list, err)
	}
}

func TestRestartReconcilesDurableCompletedExecutionBeforeDeclaringInterruption(t *testing.T) {
	for _, outcome := range []struct {
		status string
		exit   int
		reason shellruntime.BackgroundTerminalReason
	}{
		{status: shellruntime.ExecutionStatusSuccess, exit: 0, reason: shellruntime.BackgroundTerminalExit},
		{status: shellruntime.ExecutionStatusFailed, exit: 1, reason: shellruntime.BackgroundTerminalFailure},
	} {
		t.Run(outcome.status, func(t *testing.T) {
			root := t.TempDir()
			workspaces := workspace.NewManager(filepath.Join(t.TempDir(), "workspaces.json"))
			item, err := workspaces.Register(root)
			if err != nil {
				t.Fatal(err)
			}
			executionStore := filepath.Join(t.TempDir(), "executions.json")
			hub, err := shellruntime.NewPersistentExecutionHub(executionStore)
			if err != nil {
				t.Fatal(err)
			}
			run, err := hub.Begin(shellruntime.ExecutionInput{WorkspaceID: item.ID, Tool: "start_process"})
			if err != nil {
				t.Fatal(err)
			}
			registration := durableRegistration("proc_durable_" + outcome.status)
			registration.WorkspaceID = item.ID
			registration.ExecutionID = run.ID()
			storePath := filepath.Join(t.TempDir(), "deliveries.json")
			original, err := NewPersistent(nil, storePath)
			if err != nil {
				t.Fatal(err)
			}
			if !original.RegisterStart(registration) {
				t.Fatal("registration was not saved")
			}
			original.Close()
			if err := run.Finish(outcome.status, &outcome.exit, false); err != nil {
				t.Fatal(err)
			}
			reloadedHub, err := shellruntime.NewPersistentExecutionHub(executionStore)
			if err != nil {
				t.Fatal(err)
			}
			processes := shellruntime.NewProcessManagerWithExecutions(workspaces, nil, reloadedHub)
			restarted, err := NewPersistent(processes, storePath)
			if err != nil {
				t.Fatal(err)
			}
			defer restarted.Close()
			list, err := restarted.List(item.ID, registration.Owner)
			if err != nil || len(list) != 1 {
				t.Fatalf("recovered delivery=%#v err=%v", list, err)
			}
			if list[0].Status != outcome.status || list[0].Reason != outcome.reason ||
				list[0].ExitCode == nil || *list[0].ExitCode != outcome.exit {
				t.Fatalf("persisted execution outcome was replaced by interruption: %#v", list[0])
			}
		})
	}
}

func TestTerminalMaterializationRetriesWriteFailuresWithBoundedBackoff(t *testing.T) {
	path := filepath.Join(t.TempDir(), "delivery.json")
	broker, err := NewPersistent(nil, path)
	if err != nil {
		t.Fatal(err)
	}
	defer broker.Close()
	registration := durableRegistration("proc_retry_write")
	if !broker.RegisterStart(registration) {
		t.Fatal("registration rejected")
	}
	sub := broker.SubscribeDetailed()
	defer sub.Close()
	realWrite := broker.persistWrite
	failures := 2
	broker.persistWrite = func(path string, payload []byte, perm os.FileMode) error {
		if failures > 0 {
			failures--
			return errors.New("injected disk failure")
		}
		return realWrite(path, payload, perm)
	}
	event := durableTerminal(registration)
	broker.acceptTerminalEvent(event)
	if diagnostics := broker.Diagnostics(); diagnostics.PersistenceFailures != 1 ||
		diagnostics.TerminalRetryPending != 1 || diagnostics.TerminalRetryAttempts != 0 {
		t.Fatalf("missing first retry diagnostics: %#v", diagnostics)
	}
	if values, err := broker.List(registration.WorkspaceID, registration.Owner); err != nil || len(values) != 0 {
		t.Fatalf("uncommitted delivery leaked before persistence: %#v %v", values, err)
	}
	select {
	case delivery := <-sub.Events:
		t.Fatalf("failed write emitted phantom delivery: %#v", delivery)
	default:
	}
	firstDue := broker.terminalRetries[registration.ProcessID].next
	broker.retryTerminalEvents(firstDue)
	if diagnostics := broker.Diagnostics(); diagnostics.PersistenceFailures != 2 ||
		diagnostics.TerminalRetryPending != 1 || diagnostics.TerminalRetryAttempts != 1 {
		t.Fatalf("retry failure was silently discarded: %#v", diagnostics)
	}
	secondDue := broker.terminalRetries[registration.ProcessID].next
	if secondDue.Sub(firstDue) < defaultTerminalRetryInterval {
		t.Fatalf("retry did not back off: first=%v second=%v", firstDue, secondDue)
	}
	broker.retryTerminalEvents(secondDue)
	if diagnostics := broker.Diagnostics(); diagnostics.TerminalRetryPending != 0 ||
		diagnostics.TerminalRetryAttempts != 2 {
		t.Fatalf("successful retry was not acknowledged: %#v", diagnostics)
	}
	if _, pending := broker.recent[registration.ProcessID]; pending || len(broker.recentOrder) != 0 {
		t.Fatalf("persisted terminal remained in volatile replay cache: %#v", broker.recentOrder)
	}
	select {
	case delivered := <-sub.Events:
		if delivered.ProcessID != registration.ProcessID || delivered.State != DeliveryPending {
			t.Fatalf("wrong delivery after durable retry: %#v", delivered)
		}
	case <-time.After(time.Second):
		t.Fatal("successful durable retry never published delivery")
	}
	broker.retryTerminalEvents(secondDue.Add(time.Hour))
	select {
	case extra := <-sub.Events:
		t.Fatalf("replayed terminal delivered more than once: %#v", extra)
	default:
	}
	values, err := broker.List(registration.WorkspaceID, registration.Owner)
	if err != nil || len(values) != 1 {
		t.Fatalf("delivery after retry=%#v err=%v", values, err)
	}
}

func TestTerminalIdentityMismatchDoesNotOverwritePersistedRegistration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "delivery.json")
	broker, err := NewPersistent(nil, path)
	if err != nil {
		t.Fatal(err)
	}
	defer broker.Close()
	registration := durableRegistration("proc_authorized")
	if !broker.RegisterStart(registration) {
		t.Fatal("registration not persisted")
	}
	for _, event := range []shellruntime.BackgroundWorkTerminalEvent{
		func() shellruntime.BackgroundWorkTerminalEvent {
			event := durableTerminal(registration)
			event.WorkspaceID = "ws_wrong"
			return event
		}(),
		func() shellruntime.BackgroundWorkTerminalEvent {
			event := durableTerminal(registration)
			event.ExecutionID = "exec_other"
			return event
		}(),
	} {
		broker.acceptTerminalEvent(event)
		if diagnostics := broker.Diagnostics(); diagnostics.TerminalRetryPending != 0 {
			t.Fatalf("permanently unauthorized event was scheduled for persistence retry: %#v", diagnostics)
		}
	}
	if got := broker.registrations[registration.ProcessID]; got != registration {
		t.Fatalf("unauthorized terminal changed durable owner binding: %#v", got)
	}
	if values, err := broker.List(registration.WorkspaceID, registration.Owner); err != nil || len(values) != 0 {
		t.Fatalf("unauthorized terminal became visible: %#v %v", values, err)
	}
	if err := broker.ApplyTerminal(durableTerminal(registration)); err != nil {
		t.Fatalf("legitimate matching terminal was rejected: %v", err)
	}
	values, err := broker.List(registration.WorkspaceID, registration.Owner)
	if err != nil || len(values) != 1 {
		t.Fatalf("legitimate terminal not delivered: %#v %v", values, err)
	}
}

func TestTerminalFIFOIgnoresDuplicatesAndPreservesOldestEntry(t *testing.T) {
	broker := New(nil)
	defer broker.Close()
	first := durableTerminal(durableRegistration("proc_first"))
	second := durableTerminal(durableRegistration("proc_second"))
	first.Status = shellruntime.ExecutionStatusFailed
	first.Reason = shellruntime.BackgroundTerminalFailure
	if err := broker.ApplyTerminal(first); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 800; i++ {
		if err := broker.ApplyTerminal(durableTerminal(durableRegistration("proc_first"))); err != nil {
			t.Fatal(err)
		}
	}
	if err := broker.ApplyTerminal(second); err != nil {
		t.Fatal(err)
	}
	if len(broker.recent) != 2 || len(broker.recentOrder) != 2 ||
		broker.recentOrder[0] != "proc_first" || broker.recentOrder[1] != "proc_second" ||
		broker.recent["proc_first"].event.Status != shellruntime.ExecutionStatusFailed {
		t.Fatalf("duplicate terminal corrupted FIFO: %#v %#v", broker.recentOrder, broker.recent)
	}
	for i := 0; i < defaultRecentTerminals+20; i++ {
		event := durableTerminal(durableRegistration(fmt.Sprintf("proc_churn_%04d", i)))
		if err := broker.ApplyTerminal(event); err != nil {
			t.Fatal(err)
		}
	}
	if len(broker.recent) != defaultRecentTerminals ||
		len(broker.recentOrder) != defaultRecentTerminals {
		t.Fatalf("recent terminal cache grew past limit: map=%d fifo=%d", len(broker.recent), len(broker.recentOrder))
	}
	if _, ok := broker.recent["proc_first"]; ok {
		t.Fatal("oldest terminal was not evicted")
	}
	lastID := fmt.Sprintf("proc_churn_%04d", defaultRecentTerminals+19)
	if _, ok := broker.recent[lastID]; !ok {
		t.Fatal("newest terminal was evicted because of duplicate FIFO bookkeeping")
	}
	broker.recent[lastID] = terminalRecord{
		event:      broker.recent[lastID].event,
		receivedAt: time.Now().Add(-defaultRecentTTL - time.Second),
	}
	broker.pruneRecentLocked(time.Now())
	if _, ok := broker.recent[lastID]; ok {
		t.Fatal("expired terminal in FIFO tail was retained forever")
	}
}

func TestInFlightRegistrationCountAndAgeAreBounded(t *testing.T) {
	broker := New(nil)
	defer broker.Close()
	for i := 0; i < defaultMaxRegistrations; i++ {
		if !broker.RegisterStart(durableRegistration(fmt.Sprintf("proc_running_%04d", i))) {
			t.Fatalf("registration %d unexpectedly rejected", i)
		}
	}
	if broker.RegisterStart(durableRegistration("proc_over_limit")) {
		t.Fatal("unbounded in-flight registration accepted")
	}
	old := "proc_running_0000"
	broker.mu.Lock()
	broker.registeredAt[old] = time.Now().Add(-defaultRegistrationTTL - time.Second)
	broker.mu.Unlock()
	if !broker.RegisterStart(durableRegistration("proc_replaces_expired")) {
		t.Fatal("expired registration did not release capacity")
	}
	if _, exists := broker.registrations[old]; exists {
		t.Fatal("stale registration remained in memory")
	}
	if diagnostics := broker.Diagnostics(); diagnostics.Registrations != defaultMaxRegistrations {
		t.Fatalf("registration diagnostics=%#v", diagnostics)
	}
}
