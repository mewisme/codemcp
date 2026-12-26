// The header's status chip and the panel anchored to it. The chip never navigates: it opens what the gateway, workspace,
// permissions, connections and pending work look like now, with a link to the page behind each line.
import * as React from "react";
import type { Activity, ActivityRow } from "@/ui/presentation/blocks";
import type { Button, Route } from "@/ui/presentation/actions";
import { t } from "@/lib/i18n";
import { cn } from "cn";
import { Icon } from "@/components/app/icon";
import { press } from "@/components/app/press";
import { send } from "@/lib/bridge";
import { TONE_TEXT, toneOf } from "@/components/app/tone";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import "@/theme/activity.css";

/** The chip: the worst state in one word, plus the warning that the permission mode is elevated. */
export function ActivityTrigger({ activity, iconOnly, ...props }: { activity: Activity; iconOnly?: boolean } & React.ComponentProps<"button">) {
  const { trigger, elevated } = activity;
  const label = [`${t("web.activity.title")}: ${trigger.status}`, elevated].filter(Boolean).join(". ");
  return (
    <button type="button" data-key="chip:gateway" title={label} aria-label={label} {...props} className={cn("cc-health", TONE_TEXT[toneOf(trigger.tone)])}>
      <Icon name={trigger.icon} />
      {iconOnly ? null : <span className="cc-health-text">{trigger.status}</span>}
      {elevated ? <span data-elevated="" className={cn("inline-flex", TONE_TEXT.warn)}><Icon name="warning" /></span> : null}
    </button>
  );
}

export function ActivityPanel({ activity, onClose, onNavigate }: { activity: Activity; onClose: () => void; onNavigate: (to: Button | ActivityRow) => void }) {
  return (
    <>
      <div className="cc-activity-head">
        <h2 id="activity-title">{t("web.activity.title")}</h2>
        <button type="button" data-key="activity:close" className="cc-icon-button" aria-label={t("web.activity.close")} title={t("web.activity.close")} onClick={onClose}><Icon name="close" /></button>
      </div>
      <ul className="cc-activity-rows">
        {activity.rows.map((r) => (
          <React.Fragment key={r.id}>
            {r.section ? (
              <li className="cc-activity-section">
                <span>{r.section.label}</span>
                <button type="button" data-key="activity:manage" onClick={() => onNavigate(r.section!.link)}>
                  {r.section.link.icon ? <Icon name={r.section.link.icon} /> : null}{r.section.link.label}
                </button>
              </li>
            ) : null}
            <li data-tone={r.tone}>
              <button type="button" data-key={`activity:${r.id}`} onClick={() => onNavigate(r)}>
                <span className="cc-activity-label">{r.label}</span>
                <span className={cn("cc-activity-value", r.tone !== "neutral" && TONE_TEXT[toneOf(r.tone)])}><Icon name={r.icon} /><span>{r.value}</span></span>
                <span className="cc-activity-chevron" aria-hidden="true"><Icon name="chevron-right" /></span>
                {r.detail ? <span className="cc-activity-detail">{r.detail}</span> : null}
              </button>
            </li>
          </React.Fragment>
        ))}
      </ul>
      {activity.activate ? (
        <button type="button" data-key="activity:activate" className="cc-activity-activate" onClick={() => press(activity.activate!)}>
          {activity.activate.icon ? <Icon name={activity.activate.icon} /> : null}{activity.activate.label}
        </button>
      ) : null}
      <div className="cc-activity-links">
        {activity.links.map((l) => (
          <button key={l.route} type="button" data-key={`activity-link:${l.route}`} onClick={() => onNavigate(l)}>
            {l.icon ? <Icon name={l.icon} /> : null}{l.label}
          </button>
        ))}
      </div>
    </>
  );
}

/** A new state from the host only re-renders the open panel: it stays open, and neither focus nor the page scroll moves. */
export function ActivityChip({ activity, iconOnly, route }: { activity: Activity; iconOnly?: boolean; route: Route }) {
  const [open, setOpen] = React.useState(false);
  // Opening another page hands the focus to its heading; the panel must not take it back to the chip when it closes.
  const leaving = React.useRef(false);
  const navigate = (to: Button | ActivityRow): void => {
    leaving.current = to.route !== route;
    setOpen(false);
    press({ label: to.label, route: to.route! });
    // The tab follows the navigation; `press` would drop it as a double click.
    if (to.action !== undefined && to.target !== undefined) send({ type: "action", action: to.action, target: to.target });
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <ActivityTrigger activity={activity} iconOnly={iconOnly} />
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} collisionPadding={12} className="cc-activity" aria-labelledby="activity-title"
        onCloseAutoFocus={(e) => { if (leaving.current) { leaving.current = false; e.preventDefault(); } }}>
        <ActivityPanel activity={activity} onClose={() => setOpen(false)} onNavigate={navigate} />
      </PopoverContent>
    </Popover>
  );
}
