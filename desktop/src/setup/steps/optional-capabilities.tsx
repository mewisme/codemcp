import { Settings2, Wrench } from "lucide-react"
import { useState } from "react"

import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

import type { WizardConfigSection } from "../types"
import { ConfigReviewStep, type WizardSetup } from "./config-review"
import { IntegrationsReviewStep } from "./integrations"

const scopes: Array<{ value: WizardConfigSection; label: string }> = [
  { value: "runtime", label: "Runtime" },
  { value: "access", label: "Access & approvals" },
  { value: "shell", label: "Shell & execution" },
  { value: "integrations", label: "Integrations" },
  { value: "tunnel", label: "Tunnel" },
]

export function OptionalCapabilitiesStep({ setup }: { setup: WizardSetup }) {
  const [showInventory, setShowInventory] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [scope, setScope] = useState<WizardConfigSection>("integrations")

  return (
    <div className="space-y-4">
      <Card size="sm">
        <CardHeader>
          <CardTitle>Optional setup is not required</CardTitle>
          <CardDescription>
            Leave additional capabilities unchanged, or inspect and stage only
            those you intend to configure. No installation runs before Apply.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            onClick={() => setShowInventory((value) => !value)}
          >
            <Wrench />{" "}
            {showInventory
              ? "Hide optional inventory"
              : "Browse optional capabilities"}
          </Button>
          <Button
            variant="outline"
            onClick={() => {
              setShowAdvanced((value) => !value)
              if (!showAdvanced) void setup.loadSettings(undefined, true)
            }}
          >
            <Settings2 />{" "}
            {showAdvanced ? "Hide advanced settings" : "Advanced configuration"}
          </Button>
        </CardContent>
      </Card>
      {showInventory ? (
        <IntegrationsReviewStep setup={setup} showConfig={false} />
      ) : null}
      {showAdvanced ? (
        <div className="space-y-3 rounded-lg border bg-background p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold">
                Advanced configuration scopes
              </h3>
              <p className="text-xs text-muted-foreground">
                Each scope is optional; edit only settings you explicitly stage.
              </p>
            </div>
            <Select
              value={scope}
              onValueChange={(value) => setScope(value as WizardConfigSection)}
            >
              <SelectTrigger aria-label="Configuration scope" className="w-52">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {scopes.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <ConfigReviewStep step={scope} setup={setup} />
          {setup.settingsError ? (
            <Button
              variant="outline"
              disabled={setup.settingsLoading}
              onClick={() => void setup.loadSettings(undefined, true)}
            >
              Retry configuration catalog
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
