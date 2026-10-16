package telegram

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/notification"
	"go.mewis.me/codemcp/internal/secretstore"
)

const (
	defaultPollTimeout       = 30 * time.Second
	defaultReconnectMin      = 500 * time.Millisecond
	defaultReconnectMax      = 30 * time.Second
	defaultReconnectJitter   = 250 * time.Millisecond
	defaultStopTimeout       = time.Second
	defaultNavigationTimeout = 5 * time.Second
	defaultDeliveryInterval  = 40 * time.Millisecond
	maxDeliveryRetryAfter    = 30 * time.Second
	maxUpdatesPerPoll        = 100
)

type Handler func(context.Context, Update)
type ResultHandler func(context.Context, Update) error
type SetupHandler func(context.Context, Update) bool

type Health struct {
	Enabled                 bool              `json:"enabled"`
	TokenConfigured         bool              `json:"token_configured"`
	AuthorizationConfigured bool              `json:"authorization_configured"`
	TopicsConfigured        bool              `json:"topics_configured"`
	TopicsSupported         bool              `json:"topics_supported"`
	TopicsEffective         bool              `json:"topics_effective"`
	TopicStoreHealthy       bool              `json:"topic_store_healthy"`
	TopicReconcilePending   bool              `json:"topic_reconcile_pending"`
	TopicCount              int               `json:"topic_count"`
	TopicLastError          string            `json:"topic_last_error,omitempty"`
	Running                 bool              `json:"running"`
	PollingHealthy          bool              `json:"polling_healthy"`
	Reconnecting            bool              `json:"reconnecting"`
	ReconnectCount          uint64            `json:"reconnect_count"`
	NextOffset              int64             `json:"next_offset"`
	LastSuccess             time.Time         `json:"last_success,omitempty"`
	LastError               string            `json:"last_error,omitempty"`
	TransportLibrary        string            `json:"transport_library,omitempty"`
	AllowedUpdates          []string          `json:"allowed_updates,omitempty"`
	LastTransportErrorClass string            `json:"last_transport_error_class,omitempty"`
	DeliveryDegraded        bool              `json:"delivery_degraded"`
	DeliveryRateLimited     bool              `json:"delivery_rate_limited"`
	DeliveryRetryAfterMS    int64             `json:"delivery_retry_after_ms,omitempty"`
	DeliveryFailures        uint64            `json:"delivery_failures"`
	RichMessageSupported    bool              `json:"rich_message_supported"`
	RichMessageFallback     bool              `json:"rich_message_fallback"`
	MaxFileTransferBytes    int64             `json:"max_file_transfer_bytes"`
	CommandsPublished       bool              `json:"commands_published"`
	CommandCount            int               `json:"command_count"`
	CommandDrift            bool              `json:"command_drift"`
	MenuReconciled          bool              `json:"menu_reconciled"`
	MenuDriftCount          int               `json:"menu_drift_count"`
	NavigationLastError     string            `json:"navigation_last_error,omitempty"`
	SetupMode               bool              `json:"setup_mode"`
	LogsMiniApp             LogsMiniAppHealth `json:"logs_mini_app"`
}

type Options struct {
	Root             string
	Factory          func(string) API
	PollTimeout      time.Duration
	ReconnectDelay   func(int) time.Duration
	StopTimeout      time.Duration
	DeliveryInterval time.Duration
	MiniAppLauncher  QuickTunnelLauncher
	CFTunnelResolver func() (string, error)
}

type Runtime struct {
	root               string
	factory            func(string) API
	pollTimeout        time.Duration
	reconnectDelay     func(int) time.Duration
	stopTimeout        time.Duration
	deliveryInterval   time.Duration
	deliveryMu         sync.Mutex
	approvalDeliveryMu sync.Mutex
	deliveryNext       time.Time
	dispatchMu         sync.Mutex

	mu                   sync.RWMutex
	config               config.TelegramConfig
	health               Health
	fingerprint          string
	api                  API
	botUsername          string
	cancel               context.CancelFunc
	done                 chan struct{}
	handler              Handler
	resultHandler        ResultHandler
	notificationRenderer NotificationRenderer
	setupHandler         SetupHandler
	setupMode            bool
	generation           uint64
	cursor               *inboundCursorStore
	stopping             chan struct{}
	topics               *topicStore
	topicRepairScheduled bool
	approvalMessages     *approvalMessageStore
	notificationMessages map[int64]map[string]int64
	logsMiniApp          *LogsMiniAppRuntime
}

type NotificationRenderer func(context.Context, int64, notification.Message) (Screen, bool, error)

func NewRuntime(options Options) *Runtime {
	pollTimeout := options.PollTimeout
	if pollTimeout <= 0 {
		pollTimeout = defaultPollTimeout
	}
	factory := options.Factory
	if factory == nil {
		factory = func(token string) API { return newAPIClientWithPollTimeout(token, pollTimeout) }
	}
	reconnectDelay := options.ReconnectDelay
	if reconnectDelay == nil {
		reconnectDelay = func(attempt int) time.Duration {
			delay := defaultReconnectMin
			for i := 0; i < attempt && delay < defaultReconnectMax; i++ {
				delay *= 2
				if delay > defaultReconnectMax {
					delay = defaultReconnectMax
				}
			}
			jitter := time.Duration(time.Now().UnixNano() % int64(defaultReconnectJitter+1))
			if delay+jitter > defaultReconnectMax {
				return defaultReconnectMax
			}
			return delay + jitter
		}
	}
	stopTimeout := options.StopTimeout
	if stopTimeout <= 0 {
		stopTimeout = defaultStopTimeout
	}
	deliveryInterval := options.DeliveryInterval
	if deliveryInterval < 0 {
		deliveryInterval = 0
	} else if deliveryInterval == 0 {
		deliveryInterval = defaultDeliveryInterval
	}
	return &Runtime{root: options.Root, factory: factory, pollTimeout: pollTimeout, reconnectDelay: reconnectDelay, stopTimeout: stopTimeout, deliveryInterval: deliveryInterval, logsMiniApp: newLogsMiniAppRuntime(options.MiniAppLauncher, options.CFTunnelResolver)}
}

func (runtime *Runtime) SetHandler(handler Handler) {
	if runtime == nil {
		return
	}
	runtime.mu.Lock()
	runtime.handler = handler
	runtime.resultHandler = nil
	runtime.mu.Unlock()
}

// Fallible handlers can withhold acknowledgment of retryable updates. Legacy
// void handlers remain best-effort; context cancellation still gates commits.
func (runtime *Runtime) SetResultHandler(handler ResultHandler) {
	if runtime == nil {
		return
	}
	runtime.mu.Lock()
	runtime.resultHandler = handler
	runtime.handler = nil
	runtime.mu.Unlock()
}

func (runtime *Runtime) SetNotificationRenderer(renderer NotificationRenderer) {
	if runtime == nil {
		return
	}
	runtime.mu.Lock()
	runtime.notificationRenderer = renderer
	runtime.mu.Unlock()
}

func (runtime *Runtime) SetSetupHandler(handler SetupHandler) {
	if runtime == nil {
		return
	}
	runtime.mu.Lock()
	runtime.setupHandler = handler
	runtime.mu.Unlock()
}

func (runtime *Runtime) Reconcile(ctx context.Context, cfg config.TelegramConfig) error {
	return runtime.reconcile(ctx, cfg, false, false)
}

// Restart validates the replacement poller before disrupting the running
// generation. Unlike ordinary Reconcile, a matching configuration still
// replaces the poller; the previous generation survives failed preflight.
func (runtime *Runtime) Restart(ctx context.Context, cfg config.TelegramConfig) error {
	if runtime == nil {
		return errors.New("telegram runtime is unavailable")
	}
	if !cfg.Enabled || !validAuthorization(cfg.AllowedUserIDs) {
		return errors.New("telegram is disabled or authorization is incomplete")
	}
	if ctx == nil || ctx.Err() != nil {
		return errors.New("telegram runtime context is unavailable")
	}
	return runtime.reconcile(ctx, cfg, false, true)
}

func (runtime *Runtime) StartSetup(ctx context.Context, cfg config.TelegramConfig) error {
	if runtime == nil {
		return errors.New("telegram runtime is unavailable")
	}
	runtime.mu.RLock()
	hasSetupHandler := runtime.setupHandler != nil
	runtime.mu.RUnlock()
	if !hasSetupHandler {
		return errors.New("telegram setup handler is unavailable")
	}
	return runtime.reconcile(ctx, cfg, true, false)
}

func (runtime *Runtime) PromoteSetup(cfg config.TelegramConfig) error {
	if runtime == nil {
		return errors.New("telegram runtime is unavailable")
	}
	cfg = normalizeConfig(cfg)
	if !cfg.Enabled || !validAuthorization(cfg.AllowedUserIDs) {
		return errors.New("telegram authorization is incomplete")
	}
	token, err := loadToken(runtime.root)
	if err != nil {
		return err
	}
	runtime.mu.Lock()
	if runtime.cancel == nil || !runtime.setupMode {
		runtime.mu.Unlock()
		return errors.New("telegram setup runtime is not active")
	}
	api := runtime.api
	topicsSupported := runtime.health.TopicsSupported
	runtime.config = cfg
	runtime.setupMode = false
	runtime.fingerprint = runtimeFingerprint(token, cfg, false)
	runtime.health.Enabled = true
	runtime.health.AuthorizationConfigured = true
	runtime.health.SetupMode = false
	runtime.mu.Unlock()
	runtime.reconcileNavigationBounded(context.Background(), api, cfg)
	runtime.reconcileTopicsBounded(context.Background(), api, cfg, topicsSupported)
	if runtime.logsMiniApp != nil {
		_ = runtime.logsMiniApp.Reconcile(context.Background(), cfg, token)
	}
	return nil
}

func (runtime *Runtime) reconcile(ctx context.Context, cfg config.TelegramConfig, setupMode, force bool) error {
	if runtime == nil {
		return errors.New("telegram runtime is unavailable")
	}
	cfg = normalizeConfig(cfg)
	token, tokenErr := loadToken(runtime.root)
	tokenConfigured := tokenErr == nil && strings.TrimSpace(token) != ""
	authorizationConfigured := validAuthorization(cfg.AllowedUserIDs)

	if tokenErr != nil && !errors.Is(tokenErr, secretstore.ErrNotFound) {
		if force {
			return errors.New("telegram token is unavailable")
		}
		runtime.Stop()
		if runtime.logsMiniApp != nil {
			_ = runtime.logsMiniApp.Reconcile(ctx, cfg, "")
		}
		runtime.mu.Lock()
		runtime.config = cfg
		runtime.health = Health{Enabled: cfg.Enabled, TokenConfigured: false, AuthorizationConfigured: authorizationConfigured, TopicsConfigured: cfg.TopicsEnabled, SetupMode: setupMode, LastError: "telegram token is unavailable"}
		runtime.mu.Unlock()
		return tokenErr
	}
	if !tokenConfigured || (!setupMode && (!cfg.Enabled || !authorizationConfigured)) {
		if force {
			return errors.New("telegram token or authorization is unavailable")
		}
		runtime.Stop()
		if runtime.logsMiniApp != nil {
			_ = runtime.logsMiniApp.Reconcile(ctx, cfg, "")
		}
		runtime.mu.Lock()
		runtime.config = cfg
		runtime.setupMode = false
		runtime.health = Health{Enabled: cfg.Enabled, TokenConfigured: tokenConfigured, AuthorizationConfigured: authorizationConfigured, TopicsConfigured: cfg.TopicsEnabled}
		runtime.mu.Unlock()
		return nil
	}

	fingerprint := runtimeFingerprint(token, cfg, setupMode)
	runtime.mu.RLock()
	same := runtime.cancel != nil && runtime.fingerprint == fingerprint
	runtime.mu.RUnlock()
	if same && !force {
		if runtime.logsMiniApp != nil && !setupMode {
			_ = runtime.logsMiniApp.Reconcile(ctx, cfg, token)
		}
		return nil
	}

	api := runtime.factory(token)
	validateCtx := ctx
	if validateCtx == nil {
		validateCtx = context.Background()
	}
	validateCtx, cancelValidate := context.WithTimeout(validateCtx, 10*time.Second)
	botUser, validateErr := api.GetMe(validateCtx)
	cancelValidate()
	if validateErr != nil {
		// A manual restart must not tear down an otherwise healthy old
		// generation when credentials/remote validation fail before cutover.
		if force {
			return errors.New("telegram bot token validation failed")
		}
		runtime.Stop()
		runtime.mu.Lock()
		runtime.config = cfg
		runtime.setupMode = false
		runtime.health = Health{Enabled: cfg.Enabled, TokenConfigured: true, AuthorizationConfigured: authorizationConfigured, LastError: "telegram bot token validation failed"}
		runtime.mu.Unlock()
		return errors.New("telegram bot token validation failed")
	}

	cursor := newInboundCursorStore(runtime.root, token, botUser.ID)
	initialOffset, err := cursor.Load()
	if err != nil {
		return fmt.Errorf("load Telegram inbound acknowledgment cursor: %w", err)
	}
	runtime.Stop()
	runtime.mu.Lock()
	if runtime.stopping != nil {
		select {
		case <-runtime.stopping:
			runtime.stopping = nil
		default:
			runtime.mu.Unlock()
			return errors.New("Telegram previous poller has not stopped; refusing overlapping polling generations")
		}
	}
	runtime.mu.Unlock()
	if ctx == nil {
		ctx = context.Background()
	}
	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	runtime.mu.Lock()
	runtime.config = cfg
	runtime.setupMode = setupMode
	runtime.generation++
	generation := runtime.generation
	runtime.cursor = cursor
	runtime.api = api
	runtime.botUsername = botUser.Username
	runtime.cancel = cancel
	runtime.done = done
	runtime.fingerprint = fingerprint
	runtime.health = Health{
		Enabled: cfg.Enabled, TokenConfigured: true, AuthorizationConfigured: authorizationConfigured,
		TopicsConfigured: cfg.TopicsEnabled, TopicsSupported: botUser.HasTopicsEnabled,
		TopicsEffective: cfg.TopicsEnabled && botUser.HasTopicsEnabled,
		Running:         true, SetupMode: setupMode,
		NextOffset:           initialOffset,
		AllowedUpdates:       []string{"message", "callback_query"},
		RichMessageSupported: true,
		MaxFileTransferBytes: MaxFileTransferBytes,
	}
	runtime.mu.Unlock()
	if !setupMode {
		runtime.reconcileNavigationBounded(runCtx, api, cfg)
		runtime.reconcileTopicsBounded(runCtx, api, cfg, botUser.HasTopicsEnabled)
		if runtime.logsMiniApp != nil {
			_ = runtime.logsMiniApp.Reconcile(runCtx, cfg, token)
		}
	}
	go runtime.supervise(runCtx, done, api, generation)
	return nil
}

func (runtime *Runtime) Generation() uint64 {
	if runtime == nil {
		return 0
	}
	runtime.mu.RLock()
	defer runtime.mu.RUnlock()
	return runtime.generation
}

func (runtime *Runtime) Authorizes(update Update) bool {
	if runtime == nil {
		return false
	}
	runtime.mu.RLock()
	cfg := runtime.config
	setupMode := runtime.setupMode
	runtime.mu.RUnlock()
	return !setupMode && authorizedUpdate(cfg, update)
}

func (runtime *Runtime) SendScreen(ctx context.Context, chatID int64, screen Screen) error {
	if runtime == nil || chatID <= 0 {
		return errors.New("telegram runtime is unavailable")
	}
	if err := validateKeyboard(screen.Keyboard); err != nil {
		return err
	}
	runtime.mu.RLock()
	api := runtime.api
	available := runtime.health.Running && !runtime.health.SetupMode
	runtime.mu.RUnlock()
	if !available || api == nil {
		return errors.New("telegram runtime is unavailable")
	}
	rich, ok := api.(ScreenAPI)
	if !ok {
		return errors.New("telegram rich screen API is unavailable")
	}
	return runtime.deliver(ctx, func() error { return rich.SendScreen(ctx, chatID, screen) })
}

func (runtime *Runtime) SendRichMessage(ctx context.Context, chatID int64, screen Screen, options RichMessageOptions) (int64, error) {
	if runtime == nil || chatID <= 0 {
		return 0, errors.New("telegram runtime is unavailable")
	}
	if err := validateKeyboard(screen.Keyboard); err != nil {
		return 0, err
	}
	runtime.mu.RLock()
	api := runtime.api
	available := runtime.health.Running && !runtime.health.SetupMode
	runtime.mu.RUnlock()
	if !available || api == nil {
		return 0, errors.New("telegram runtime is unavailable")
	}
	rich, ok := api.(RichMessageAPI)
	if !ok {
		return 0, errors.New("telegram rich message API is unavailable")
	}
	return runtime.deliverValue(ctx, func() (int64, error) { return rich.SendRichMessage(ctx, chatID, screen, options) })
}

func (runtime *Runtime) SendChatAction(ctx context.Context, chatID int64, action string) error {
	if runtime == nil || chatID <= 0 || strings.TrimSpace(action) == "" {
		return errors.New("telegram runtime is unavailable")
	}
	runtime.mu.RLock()
	api := runtime.api
	available := runtime.health.Running && !runtime.health.SetupMode
	runtime.mu.RUnlock()
	if !available || api == nil {
		return errors.New("telegram runtime is unavailable")
	}
	rich, ok := api.(RichMessageAPI)
	if !ok {
		return errors.New("telegram chat action API is unavailable")
	}
	return rich.SendChatAction(ctx, chatID, action)
}

func (runtime *Runtime) SendChatActionToTopic(ctx context.Context, chatID int64, role TopicRole, action string) error {
	if runtime == nil || chatID <= 0 || strings.TrimSpace(action) == "" {
		return errors.New("telegram runtime is unavailable")
	}
	runtime.mu.RLock()
	api, topics := runtime.api, runtime.topics
	effective := runtime.health.TopicsEffective
	runtime.mu.RUnlock()
	if effective && topics != nil {
		if threadID := topics.get(chatID, role); threadID > 0 {
			if topicAPI, ok := api.(TopicAPI); ok {
				err := topicAPI.SendChatActionThread(ctx, chatID, threadID, action)
				if err == nil {
					return nil
				}
				if kind := transportErrorKind(err); kind != transportErrorBadRequest && kind != transportErrorNotFound {
					return err
				}
				runtime.invalidateManagedTopic(chatID, role)
			}
		}
	}
	return runtime.SendChatAction(ctx, chatID, action)
}

func (runtime *Runtime) SendDocument(ctx context.Context, chatID int64, upload DocumentUpload) error {
	if runtime == nil || chatID <= 0 {
		return errors.New("telegram runtime is unavailable")
	}
	if err := ValidateDocumentUpload(upload); err != nil {
		return err
	}
	runtime.mu.RLock()
	api := runtime.api
	available := runtime.health.Running && !runtime.health.SetupMode
	runtime.mu.RUnlock()
	if !available || api == nil {
		return errors.New("telegram runtime is unavailable")
	}
	documents, ok := api.(DocumentAPI)
	if !ok {
		return errors.New("telegram document API is unavailable")
	}
	return runtime.deliver(ctx, func() error { return documents.SendDocument(ctx, chatID, upload) })
}

func (runtime *Runtime) SendDocumentToTopic(ctx context.Context, chatID int64, role TopicRole, upload DocumentUpload) error {
	if runtime == nil || chatID <= 0 {
		return errors.New("telegram runtime is unavailable")
	}
	if err := ValidateDocumentUpload(upload); err != nil {
		return err
	}
	runtime.mu.RLock()
	api, topics := runtime.api, runtime.topics
	effective := runtime.health.TopicsEffective
	runtime.mu.RUnlock()
	if effective && topics != nil {
		if threadID := topics.get(chatID, role); threadID > 0 {
			if topicAPI, ok := api.(TopicAPI); ok {
				err := runtime.deliver(ctx, func() error { return topicAPI.SendDocumentThread(ctx, chatID, threadID, upload) })
				if err == nil {
					return nil
				}
				if kind := transportErrorKind(err); kind != transportErrorBadRequest && kind != transportErrorNotFound {
					return err
				}
				runtime.invalidateManagedTopic(chatID, role)
			}
		}
	}
	return runtime.SendDocument(ctx, chatID, upload)
}

func (runtime *Runtime) SendRichMessageToTopic(ctx context.Context, chatID int64, role TopicRole, screen Screen, options RichMessageOptions) (int64, error) {
	if runtime == nil || chatID <= 0 {
		return 0, errors.New("telegram runtime is unavailable")
	}
	if err := validateKeyboard(screen.Keyboard); err != nil {
		return 0, err
	}
	runtime.mu.RLock()
	api, topics := runtime.api, runtime.topics
	effective := runtime.health.TopicsEffective
	runtime.mu.RUnlock()
	if effective && topics != nil {
		if threadID := topics.get(chatID, role); threadID > 0 {
			if topicAPI, ok := api.(TopicAPI); ok {
				messageID, err := runtime.deliverValue(ctx, func() (int64, error) { return topicAPI.SendRichMessageThread(ctx, chatID, threadID, screen, options) })
				if err == nil {
					return messageID, nil
				}
				if kind := transportErrorKind(err); kind != transportErrorBadRequest && kind != transportErrorNotFound {
					return 0, err
				}
				runtime.invalidateManagedTopic(chatID, role)
			}
		}
	}
	return runtime.SendRichMessage(ctx, chatID, screen, options)
}

func (runtime *Runtime) DownloadDocument(ctx context.Context, document Document) ([]byte, error) {
	if runtime == nil {
		return nil, errors.New("telegram runtime is unavailable")
	}
	if err := ValidateDocument(document); err != nil {
		return nil, err
	}
	runtime.mu.RLock()
	api := runtime.api
	available := runtime.health.Running && !runtime.health.SetupMode
	runtime.mu.RUnlock()
	if !available || api == nil {
		return nil, errors.New("telegram runtime is unavailable")
	}
	documents, ok := api.(DocumentAPI)
	if !ok {
		return nil, errors.New("telegram document API is unavailable")
	}
	return documents.DownloadDocument(ctx, document)
}

func (runtime *Runtime) EditScreen(ctx context.Context, chatID, messageID int64, screen Screen) error {
	if runtime == nil || chatID <= 0 || messageID <= 0 {
		return errors.New("telegram runtime is unavailable")
	}
	if err := validateKeyboard(screen.Keyboard); err != nil {
		return err
	}
	runtime.mu.RLock()
	api := runtime.api
	available := runtime.health.Running && !runtime.health.SetupMode
	runtime.mu.RUnlock()
	if !available || api == nil {
		return errors.New("telegram runtime is unavailable")
	}
	rich, ok := api.(ScreenAPI)
	if !ok {
		return errors.New("telegram rich screen API is unavailable")
	}
	err := runtime.deliver(ctx, func() error { return rich.EditScreen(ctx, chatID, messageID, screen) })
	if transportErrorKind(err) == transportErrorStaleMessage {
		return runtime.SendScreen(ctx, chatID, screen)
	}
	return err
}

func (runtime *Runtime) AnswerCallback(ctx context.Context, callbackID, text string, alert bool) error {
	if runtime == nil || strings.TrimSpace(callbackID) == "" {
		return nil
	}
	runtime.mu.RLock()
	api := runtime.api
	runtime.mu.RUnlock()
	rich, ok := api.(ScreenAPI)
	if !ok {
		return errors.New("telegram rich screen API is unavailable")
	}
	return rich.AnswerCallback(ctx, callbackID, text, alert)
}

func (runtime *Runtime) DeleteMessage(ctx context.Context, chatID, messageID int64) error {
	if runtime == nil || chatID <= 0 || messageID <= 0 {
		return errors.New("telegram runtime is unavailable")
	}
	runtime.mu.RLock()
	api := runtime.api
	available := runtime.health.Running && !runtime.health.SetupMode
	runtime.mu.RUnlock()
	if !available || api == nil {
		return errors.New("telegram runtime is unavailable")
	}
	dismiss, ok := api.(MessageDismissAPI)
	if !ok {
		return errors.New("telegram message dismissal is unavailable")
	}
	return dismiss.DeleteMessage(ctx, chatID, messageID)
}

func (runtime *Runtime) SetChatMenuButton(ctx context.Context, userID int64, button MenuButton) error {
	navigation, err := runtime.authorizedNavigationAPI(userID)
	if err != nil {
		return err
	}
	if button.Type != MenuButtonCommands && button.Type != MenuButtonDefault {
		return errors.New("unsupported telegram chat menu button")
	}
	return navigation.SetChatMenuButton(ctx, userID, button)
}

func (runtime *Runtime) GetChatMenuButton(ctx context.Context, userID int64) (MenuButton, error) {
	navigation, err := runtime.authorizedNavigationAPI(userID)
	if err != nil {
		return MenuButton{}, err
	}
	return navigation.GetChatMenuButton(ctx, userID)
}

func (runtime *Runtime) authorizedNavigationAPI(userID int64) (NavigationAPI, error) {
	if runtime == nil || userID <= 0 {
		return nil, errors.New("telegram authorized private user is required")
	}
	runtime.mu.RLock()
	api := runtime.api
	cfg := runtime.config
	available := runtime.health.Running && runtime.health.AuthorizationConfigured && !runtime.health.SetupMode
	runtime.mu.RUnlock()
	if !available || api == nil || !containsUserID(cfg.AllowedUserIDs, userID) {
		return nil, errors.New("telegram authorized private user is required")
	}
	navigation, ok := api.(NavigationAPI)
	if !ok {
		return nil, errors.New("telegram bot menu API is unavailable")
	}
	return navigation, nil
}

type navigationSyncResult struct {
	CommandsPublished bool
	CommandCount      int
	CommandDrift      bool
	MenuReconciled    bool
	MenuDriftCount    int
}

func (runtime *Runtime) reconcileNavigationBounded(ctx context.Context, api API, cfg config.TelegramConfig) {
	if api == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithTimeout(ctx, defaultNavigationTimeout)
	defer cancel()
	result, err := reconcileNavigation(ctx, api, cfg)
	runtime.mu.Lock()
	if runtime.health.Running && !runtime.health.SetupMode {
		runtime.health.CommandsPublished = result.CommandsPublished
		runtime.health.CommandCount = result.CommandCount
		runtime.health.CommandDrift = result.CommandDrift
		runtime.health.MenuReconciled = result.MenuReconciled
		runtime.health.MenuDriftCount = result.MenuDriftCount
		if err != nil {
			runtime.health.NavigationLastError = "telegram command menu reconciliation failed"
		} else {
			runtime.health.NavigationLastError = ""
		}
	}
	runtime.mu.Unlock()
}

func reconcileNavigation(ctx context.Context, api API, cfg config.TelegramConfig) (navigationSyncResult, error) {
	navigation, ok := api.(NavigationAPI)
	if !ok {
		return navigationSyncResult{}, nil
	}
	expected := Commands()
	result := navigationSyncResult{CommandCount: len(expected), MenuReconciled: true}
	var joined error

	if inspection, ok := api.(NavigationInspectionAPI); ok {
		if actual, err := inspection.GetCommands(ctx); err != nil {
			joined = errors.Join(joined, err)
		} else if !commandsEqual(actual, expected) {
			result.CommandDrift = true
		}
	}
	if err := navigation.SetCommands(ctx, expected); err != nil {
		joined = errors.Join(joined, err)
	} else {
		result.CommandsPublished = true
	}
	if inspection, ok := api.(NavigationInspectionAPI); ok {
		if actual, err := inspection.GetCommands(ctx); err != nil {
			joined = errors.Join(joined, err)
			result.CommandsPublished = false
		} else {
			result.CommandDrift = !commandsEqual(actual, expected)
			result.CommandsPublished = result.CommandsPublished && !result.CommandDrift
		}
	}

	for _, userID := range cfg.AllowedUserIDs {
		if userID <= 0 {
			continue
		}
		if cleanup, ok := api.(ReplyKeyboardAPI); ok {
			// The retired native user picker used a persistent reply keyboard.
			// Remove any stale copy left in an authorized private chat.
			_ = cleanup.ClearReplyKeyboard(ctx, userID)
		}
		if current, err := navigation.GetChatMenuButton(ctx, userID); err == nil && current.Type != MenuButtonCommands {
			result.MenuDriftCount++
		}
		if err := navigation.SetChatMenuButton(ctx, userID, MenuButton{Type: MenuButtonCommands}); err != nil {
			result.MenuReconciled = false
			joined = errors.Join(joined, err)
			continue
		}
		current, err := navigation.GetChatMenuButton(ctx, userID)
		if err != nil {
			result.MenuReconciled = false
			joined = errors.Join(joined, err)
			continue
		}
		if current.Type != MenuButtonCommands {
			result.MenuReconciled = false
			result.MenuDriftCount++
		}
	}
	return result, joined
}

func commandsEqual(left, right []Command) bool {
	if len(left) != len(right) {
		return false
	}
	for index := range left {
		if strings.TrimSpace(left[index].Name) != strings.TrimSpace(right[index].Name) ||
			strings.TrimSpace(left[index].Description) != strings.TrimSpace(right[index].Description) {
			return false
		}
	}
	return true
}

func containsUserID(values []int64, userID int64) bool {
	for _, value := range values {
		if value == userID {
			return true
		}
	}
	return false
}

func (runtime *Runtime) Stop() {
	if runtime == nil {
		return
	}
	if runtime.logsMiniApp != nil {
		runtime.logsMiniApp.Stop()
	}
	runtime.mu.Lock()
	cancel := runtime.cancel
	done := runtime.done
	runtime.generation++ // Fence callbacks that outlive the stop deadline.
	runtime.cancel = nil
	runtime.done = nil
	runtime.api = nil
	runtime.botUsername = ""
	runtime.fingerprint = ""
	runtime.health.Running = false
	runtime.health.PollingHealthy = false
	runtime.health.Reconnecting = false
	runtime.health.SetupMode = false
	runtime.setupMode = false
	runtime.cursor = nil
	runtime.mu.Unlock()
	if cancel == nil {
		return
	}
	cancel()
	if done != nil {
		timer := time.NewTimer(runtime.stopTimeout)
		defer timer.Stop()
		select {
		case <-done:
			runtime.mu.Lock()
			if runtime.stopping == done {
				runtime.stopping = nil
			}
			runtime.mu.Unlock()
		case <-timer.C:
			runtime.mu.Lock()
			runtime.stopping = done
			runtime.health.LastError = "telegram poller shutdown exceeded its deadline"
			runtime.mu.Unlock()
		}
	}
}

func (runtime *Runtime) Health() Health {
	if runtime == nil {
		return Health{}
	}
	runtime.mu.RLock()
	health := runtime.health
	api := runtime.api
	runtime.mu.RUnlock()
	if diagnostics, ok := api.(transportDiagnosticsAPI); ok {
		value := diagnostics.Diagnostics()
		health.TransportLibrary = value.Library
		health.AllowedUpdates = append([]string(nil), value.AllowedUpdates...)
		health.RichMessageSupported = value.RichMessageSupported
		health.RichMessageFallback = value.RichMessageFallback
		health.MaxFileTransferBytes = value.MaxFileTransferBytes
	} else if api != nil {
		if health.TransportLibrary == "" {
			health.TransportLibrary = "custom"
		}
		if len(health.AllowedUpdates) == 0 {
			health.AllowedUpdates = []string{"message", "callback_query"}
		}
		if health.MaxFileTransferBytes == 0 {
			health.MaxFileTransferBytes = MaxFileTransferBytes
		}
		_, health.RichMessageSupported = api.(RichMessageAPI)
	}
	if runtime.logsMiniApp != nil {
		health.LogsMiniApp = runtime.logsMiniApp.Health()
	}
	return health
}

func (runtime *Runtime) Diagnostics() Health {
	health := runtime.Health()
	health.LogsMiniApp.PublicURL = ""
	return health
}

func (runtime *Runtime) Available() bool {
	health := runtime.Health()
	return health.Running && health.PollingHealthy && health.AuthorizationConfigured
}

func (runtime *Runtime) SendNotification(ctx context.Context, message notification.Message) error {
	if runtime == nil {
		return notification.ErrProviderUnavailable
	}
	runtime.mu.RLock()
	api := runtime.api
	users := append([]int64(nil), runtime.config.AllowedUserIDs...)
	available := runtime.health.Running && runtime.health.Enabled && runtime.health.AuthorizationConfigured && !runtime.health.SetupMode
	topicsEffective := runtime.health.TopicsEffective
	topics := runtime.topics
	renderer := runtime.notificationRenderer
	runtime.mu.RUnlock()
	if !available || api == nil {
		return notification.ErrProviderUnavailable
	}
	text := strings.TrimSpace(message.Title)
	if body := strings.TrimSpace(message.Body); body != "" {
		if text != "" {
			text += "\n\n"
		}
		text += body
	}
	if text == "" {
		text = string(message.Kind)
	}
	var result error
	role := topicRoleForNotification(message.Kind)
	for _, userID := range users {
		if renderer != nil {
			screen, handled, renderErr := renderer(ctx, userID, message)
			if renderErr != nil {
				result = errors.Join(result, renderErr)
				continue
			}
			if handled {
				if err := runtime.handleRenderedNotification(ctx, userID, role, message, screen); err != nil {
					result = errors.Join(result, err)
				}
				continue
			}
		}
		if topicsEffective && topics != nil {
			threadID := topics.get(userID, role)
			if threadID > 0 {
				if topicAPI, ok := api.(TopicAPI); ok {
					err := runtime.deliver(ctx, func() error { return topicAPI.SendMessageThread(ctx, userID, threadID, text) })
					if err == nil {
						continue
					}
					if kind := transportErrorKind(err); kind == transportErrorBadRequest || kind == transportErrorNotFound {
						runtime.invalidateManagedTopic(userID, role)
					} else {
						result = errors.Join(result, err)
						continue
					}
				}
			}
		}
		if err := runtime.deliver(ctx, func() error { return api.SendMessage(ctx, userID, text) }); err != nil {
			result = errors.Join(result, err)
		}
	}
	if result != nil {
		runtime.mu.Lock()
		runtime.health.DeliveryDegraded = true
		runtime.mu.Unlock()
	}
	return result
}

func (runtime *Runtime) handleRenderedNotification(ctx context.Context, chatID int64, role TopicRole, message notification.Message, screen Screen) error {
	if runtime == nil {
		return notification.ErrProviderUnavailable
	}
	requestID := strings.TrimSpace(message.RequestID)
	isApproval := requestID != "" && (message.Kind == notification.KindApprovalPending || message.Kind == notification.KindApprovalResolved || message.Kind == notification.KindApprovalUpdated)
	messageKey := strings.TrimSpace(message.ID)
	if !isApproval && message.Kind == notification.KindBackgroundJobFinished && messageKey != "" {
		runtime.mu.Lock()
		if runtime.notificationMessages == nil {
			runtime.notificationMessages = map[int64]map[string]int64{}
		}
		refs := runtime.notificationMessages[chatID]
		if refs == nil {
			refs = map[string]int64{}
			runtime.notificationMessages[chatID] = refs
		}
		messageID := refs[messageKey]
		runtime.mu.Unlock()
		if message.Update {
			if messageID <= 0 {
				_, err := runtime.SendRichMessageToTopic(ctx, chatID, role, screen, RichMessageOptions{})
				return err
			}
			if err := runtime.editTrackedScreen(ctx, chatID, messageID, screen); err == nil {
				runtime.mu.Lock()
				delete(refs, messageKey)
				runtime.mu.Unlock()
				return nil
			} else if kind := transportErrorKind(err); kind != transportErrorStaleMessage && kind != transportErrorNotFound {
				return err
			}
			if _, err := runtime.SendRichMessageToTopic(ctx, chatID, role, screen, RichMessageOptions{}); err != nil {
				return err
			}
			runtime.mu.Lock()
			delete(refs, messageKey)
			runtime.mu.Unlock()
			return nil
		}
		messageID, err := runtime.SendRichMessageToTopic(ctx, chatID, role, screen, RichMessageOptions{})
		if err != nil {
			return err
		}
		runtime.mu.Lock()
		refs[messageKey] = messageID
		runtime.mu.Unlock()
		return nil
	}
	if !isApproval {
		_, err := runtime.SendRichMessageToTopic(ctx, chatID, role, screen, RichMessageOptions{})
		return err
	}
	runtime.mu.Lock()
	if runtime.approvalMessages == nil {
		runtime.approvalMessages = newApprovalMessageStore(runtime.root)
	}
	store := runtime.approvalMessages
	runtime.mu.Unlock()
	runtime.approvalDeliveryMu.Lock()
	defer runtime.approvalDeliveryMu.Unlock()
	if message.Kind == notification.KindApprovalUpdated || message.Kind == notification.KindApprovalPending {
		if messageID := store.get(chatID, requestID); messageID > 0 {
			if err := runtime.editTrackedScreen(ctx, chatID, messageID, screen); err == nil {
				return nil
			} else if kind := transportErrorKind(err); kind != transportErrorStaleMessage && kind != transportErrorNotFound {
				return err
			}
		}
		messageID, err := runtime.SendRichMessageToTopic(ctx, chatID, role, screen, RichMessageOptions{})
		if err != nil {
			return err
		}
		return store.put(chatID, requestID, messageID)
	}
	if message.Kind == notification.KindApprovalResolved {
		if messageID := store.get(chatID, requestID); messageID > 0 {
			if err := runtime.DeleteMessage(ctx, chatID, messageID); err != nil {
				kind := transportErrorKind(err)
				if kind != transportErrorBadRequest && kind != transportErrorNotFound {
					return err
				}
			}
			if err := store.delete(chatID, requestID); err != nil {
				return err
			}
		}
	}
	messageID, err := runtime.SendRichMessageToTopic(ctx, chatID, role, screen, RichMessageOptions{})
	if err != nil {
		return err
	}
	_ = messageID
	return nil
}

// Unlike EditScreen, an approval or completion update must observe whether
// the original Telegram message still exists. The caller can then send a
// fresh topic-aware message and persist its new ID before acknowledging.
func (runtime *Runtime) editTrackedScreen(ctx context.Context, chatID, messageID int64, screen Screen) error {
	runtime.mu.RLock()
	api := runtime.api
	available := runtime.health.Running && !runtime.health.SetupMode
	runtime.mu.RUnlock()
	if !available || api == nil {
		return errors.New("telegram runtime is unavailable")
	}
	rich, ok := api.(ScreenAPI)
	if !ok {
		return errors.New("telegram rich screen API is unavailable")
	}
	return runtime.deliver(ctx, func() error { return rich.EditScreen(ctx, chatID, messageID, screen) })
}

func (runtime *Runtime) SendSetupMessage(ctx context.Context, chatID int64, text string) error {
	if runtime == nil || chatID <= 0 {
		return errors.New("telegram setup transport is unavailable")
	}
	runtime.mu.RLock()
	api := runtime.api
	setupMode := runtime.setupMode && runtime.health.Running
	runtime.mu.RUnlock()
	if !setupMode || api == nil {
		return errors.New("telegram setup transport is unavailable")
	}
	return runtime.deliver(ctx, func() error { return api.SendMessage(ctx, chatID, strings.TrimSpace(text)) })
}

func (runtime *Runtime) supervise(ctx context.Context, done chan struct{}, api API, generation uint64) {
	defer close(done)
	poller, ok := api.(pollingAPI)
	if !ok {
		if stream, supportsStream := api.(streamingAPI); supportsStream {
			runtime.superviseStream(ctx, stream, generation)
			return
		}
		runtime.markPollFailureFor(generation, errors.New("telegram transport does not support long polling"))
		return
	}
	attempt := 0
	for {
		if ctx.Err() != nil {
			return
		}
		updates, err := poller.GetUpdates(ctx, runtime.offset(), maxUpdatesPerPoll, runtime.pollTimeout)
		if ctx.Err() != nil {
			return
		}
		if err == nil {
			err = runtime.dispatchBatchForGeneration(ctx, updates, generation)
		}
		if err != nil {
			runtime.markPollFailureFor(generation, err)
			delay := runtime.reconnectDelay(attempt)
			var transportFailure *transportError
			if errors.As(err, &transportFailure) && transportFailure.RetryAfter > delay {
				delay = transportFailure.RetryAfter
			}
			attempt++
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
				continue
			}
		}
		attempt = 0
		runtime.markPollSuccessFor(generation)
	}
}

func (runtime *Runtime) superviseStream(ctx context.Context, stream streamingAPI, generation uint64) {
	attempt := 0
	for {
		if ctx.Err() != nil {
			return
		}
		streamCtx, stopStream := context.WithCancel(ctx)
		var dispatchFailure error
		err := stream.StartUpdates(streamCtx, runtime.offset(), func(handlerCtx context.Context, update Update) {
			if deliveryErr := runtime.dispatchBatchForGeneration(handlerCtx, []Update{update}, generation); deliveryErr != nil {
				dispatchFailure = deliveryErr
				stopStream()
			}
		}, func(event pollEvent) {
			if event.Success {
				runtime.markPollSuccessFor(generation)
				return
			}
			if event.Err != nil {
				runtime.markPollFailureFor(generation, event.Err)
			}
		})
		stopStream()
		if ctx.Err() != nil {
			return
		}
		if dispatchFailure != nil {
			err = dispatchFailure
		}
		if err == nil {
			err = errors.New("telegram long polling stopped")
		}
		runtime.markPollFailureFor(generation, err)
		delay := runtime.reconnectDelay(attempt)
		attempt++
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

func (runtime *Runtime) dispatchBatch(ctx context.Context, updates []Update) {
	runtime.mu.RLock()
	generation := runtime.generation
	runtime.mu.RUnlock()
	_ = runtime.dispatchBatchForGeneration(ctx, updates, generation)
}

func (runtime *Runtime) dispatchBatchForGeneration(ctx context.Context, updates []Update, generation uint64) error {
	runtime.dispatchMu.Lock()
	defer runtime.dispatchMu.Unlock()
	if len(updates) > maxUpdatesPerPoll {
		updates = updates[:maxUpdatesPerPoll]
	}
	updates = append([]Update(nil), updates...)
	slices.SortFunc(updates, func(left, right Update) int {
		if left.UpdateID < right.UpdateID {
			return -1
		}
		if left.UpdateID > right.UpdateID {
			return 1
		}
		return 0
	})
	for _, update := range updates {
		if err := ctx.Err(); err != nil {
			return err
		}
		runtime.mu.RLock()
		if generation != runtime.generation || (runtime.cancel == nil && generation != 0) {
			runtime.mu.RUnlock()
			return context.Canceled
		}
		if update.UpdateID < runtime.health.NextOffset {
			runtime.mu.RUnlock()
			continue
		}
		cfg := runtime.config
		handler := runtime.handler
		resultHandler := runtime.resultHandler
		setupHandler := runtime.setupHandler
		setupMode := runtime.setupMode
		runtime.mu.RUnlock()
		if setupMode {
			if setupHandler != nil {
				setupHandler(ctx, update)
			}
		} else if authorizedUpdate(cfg, update) {
			if resultHandler != nil {
				if err := resultHandler(ctx, update); err != nil {
					return err
				}
			} else if handler != nil {
				handler(ctx, update)
			}
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		runtime.mu.Lock()
		if generation != runtime.generation || (runtime.cancel == nil && generation != 0) || ctx.Err() != nil {
			runtime.mu.Unlock()
			return context.Canceled
		}
		next := update.UpdateID + 1
		if runtime.cursor != nil {
			committed, err := runtime.cursor.Commit(next)
			if err != nil {
				runtime.health.LastError = "telegram inbound update acknowledgment could not be persisted"
				runtime.mu.Unlock()
				return err
			}
			next = committed
		}
		runtime.health.NextOffset = max(runtime.health.NextOffset, next)
		runtime.mu.Unlock()
	}
	return nil
}

func (runtime *Runtime) offset() int64 {
	runtime.mu.RLock()
	defer runtime.mu.RUnlock()
	return runtime.health.NextOffset
}

func (runtime *Runtime) markPollFailure(err error) {
	runtime.mu.RLock()
	generation := runtime.generation
	runtime.mu.RUnlock()
	runtime.markPollFailureFor(generation, err)
}

func (runtime *Runtime) markPollFailureFor(generation uint64, err error) {
	runtime.mu.Lock()
	if generation != runtime.generation || runtime.cancel == nil {
		runtime.mu.Unlock()
		return
	}
	runtime.health.PollingHealthy = false
	runtime.health.Reconnecting = true
	runtime.health.ReconnectCount++
	kind := transportErrorKind(err)
	runtime.health.LastTransportErrorClass = string(kind)
	switch kind {
	case transportErrorRateLimited:
		runtime.health.LastError = "telegram polling rate limited"
	case transportErrorForbidden:
		runtime.health.LastError = "telegram polling forbidden"
	case transportErrorBadRequest:
		runtime.health.LastError = "telegram polling bad request"
	case transportErrorUnauthorized:
		runtime.health.LastError = "telegram polling unauthorized"
	case transportErrorConflict:
		runtime.health.LastError = "telegram polling conflict"
	default:
		runtime.health.LastError = "telegram polling failed"
	}
	runtime.mu.Unlock()
}

func (runtime *Runtime) markPollSuccess() {
	runtime.mu.RLock()
	generation := runtime.generation
	runtime.mu.RUnlock()
	runtime.markPollSuccessFor(generation)
}

func (runtime *Runtime) markPollSuccessFor(generation uint64) {
	runtime.mu.Lock()
	if generation != runtime.generation || runtime.cancel == nil {
		runtime.mu.Unlock()
		return
	}
	runtime.health.PollingHealthy = true
	runtime.health.Reconnecting = false
	runtime.health.LastSuccess = time.Now().UTC()
	runtime.health.LastError = ""
	runtime.mu.Unlock()
}

func authorizedUpdate(cfg config.TelegramConfig, update Update) bool {
	allowed := func(id int64) bool { return slices.Contains(cfg.AllowedUserIDs, id) }
	if update.Message != nil {
		message := update.Message
		return message.From != nil && message.Chat.Type == "private" && message.Chat.ID == message.From.ID && allowed(message.From.ID)
	}
	if update.CallbackQuery != nil {
		callback := update.CallbackQuery
		return callback.Message != nil && callback.Message.Chat.Type == "private" && callback.Message.Chat.ID == callback.From.ID && allowed(callback.From.ID)
	}
	return false
}

func normalizeConfig(cfg config.TelegramConfig) config.TelegramConfig {
	ids := append([]int64(nil), cfg.AllowedUserIDs...)
	slices.Sort(ids)
	cfg.AllowedUserIDs = slices.Compact(ids)
	return cfg
}

func validAuthorization(ids []int64) bool {
	if len(ids) == 0 {
		return false
	}
	for _, id := range ids {
		if id <= 0 {
			return false
		}
	}
	return true
}

func runtimeFingerprint(token string, cfg config.TelegramConfig, setupMode bool) string {
	hash := sha256.Sum256([]byte(fmt.Sprintf("%s|%t|%v|%t|%t", token, cfg.Enabled, cfg.AllowedUserIDs, cfg.TopicsEnabled, setupMode)))
	return hex.EncodeToString(hash[:])
}
