package page

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	tea "charm.land/bubbletea/v2"

	"go.mewis.me/codemcp/internal/application"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/interface/tui/component"
)

func (page *ConfigPage) initConfigEditor() error {
	if page == nil || page.action == "" || page.editor != nil {
		return nil
	}
	page.err, page.notice = nil, ""
	switch {
	case page.action == "edit" && page.resourceID != "":
		spec, ok := config.FieldByKey(page.resourceID)
		if !ok {
			return fmt.Errorf("unknown config field: %s", page.resourceID)
		}
		if !spec.Editable {
			return fmt.Errorf("%s is read-only", spec.Key)
		}
		editor, data, err := newConfigFieldEditor(page.overview.Config, spec)
		if err != nil {
			return err
		}
		page.command, page.targetKey, page.editor, page.fieldForm = ConfigEdit, spec.Key, &editor, data
	case page.action == "patch" && page.resourceID == "":
		editor, data := newConfigPatchEditor()
		page.command, page.editor, page.patchForm = ConfigPatch, &editor, data
	case page.action == "telegram-setup" && page.resourceID == "":
		editor, data := newTelegramSetupEditor()
		page.command, page.editor, page.telegramForm = ConfigTelegramSetup, &editor, data
	default:
		return fmt.Errorf("unsupported config editor route")
	}
	page.resizeConfigEditor()
	return nil
}

func (page *ConfigPage) submitConfigEditor() tea.Cmd {
	if page == nil || page.editor == nil || page.editor.Submitting() {
		return nil
	}
	if err := page.editor.Validate(); err != nil {
		page.editor.SetFeedback("", err)
		return nil
	}
	switch page.command {
	case ConfigEdit:
		key, raw := page.targetKey, configFieldFormValue(page.fieldForm)
		page.editor.SetSubmitting(true)
		return page.startOperation(ConfigEdit, "Saving configuration", func(ctx context.Context) configOperationMsg {
			result, err := application.SetConfigField(ctx, key, raw)
			return configOperationMsg{command: ConfigEdit, mutation: result, err: err}
		})
	case ConfigPatch:
		if page.patchForm == nil {
			return nil
		}
		changes, err := parseConfigPatchChanges(page.patchForm.Changes)
		if err != nil {
			page.editor.SetFeedback("", err)
			return nil
		}
		page.editor.SetSubmitting(true)
		return page.startOperation(ConfigPatch, "Applying configuration patch", func(ctx context.Context) configOperationMsg {
			result, err := application.NewSettingService().Apply(ctx, changes)
			return configOperationMsg{command: ConfigPatch, apply: result, err: err}
		})
	case ConfigTelegramSetup:
		if page.telegramForm == nil {
			return nil
		}
		userID, err := strconv.ParseInt(strings.TrimSpace(page.telegramForm.UserID), 10, 64)
		if err != nil || userID <= 0 {
			page.editor.SetFeedback("", fmt.Errorf("authorized user ID must be a positive integer"))
			return nil
		}
		input := application.TelegramSetupInput{Token: page.telegramForm.Token, UserID: userID}
		page.editor.SetSubmitting(true)
		return page.startOperation(ConfigTelegramSetup, "Configuring Telegram", func(ctx context.Context) configOperationMsg {
			result, err := application.SetupTelegram(ctx, input)
			return configOperationMsg{command: ConfigTelegramSetup, telegram: result, err: err}
		})
	default:
		page.editor.SetFeedback("", fmt.Errorf("unsupported config editor action: %s", page.command))
		return nil
	}
}

func (page *ConfigPage) configEditorParentNavigation() tea.Cmd {
	if page == nil {
		return nil
	}
	path := []string{"config"}
	if page.command == ConfigEdit && page.targetKey != "" {
		path = []string{"config", page.targetKey}
	}
	return func() tea.Msg { return NavigateMsg{Path: path, Replace: true} }
}

func (page *ConfigPage) configEditorView(width, height int) string {
	if page == nil || page.editor == nil {
		return ""
	}
	page.width, page.height = width, height
	page.resizeConfigEditor()
	return page.editor.View()
}

func (page *ConfigPage) resizeConfigEditor() {
	if page == nil || page.editor == nil || page.width <= 0 || page.height <= 0 {
		return
	}
	page.editor.Resize(page.width, page.height)
}

func (page *ConfigPage) configEditorMouseTargets(originX, originY, z int) []component.MouseTarget {
	if page == nil || page.editor == nil {
		return nil
	}
	return page.editor.MouseTargets(originX, originY, z)
}
