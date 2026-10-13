import { useState } from "react"

import { ScrollArea, ScrollBar } from "@/components/ui/scroll-area"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"

import { AppearanceEffects } from "./appearance-effects"
import { AppearanceGeneral } from "./appearance-general"
import { AppearanceWallpaper } from "./appearance-wallpaper"
import { useDesktopPresentation } from "./state"

export function DesktopAppearancePage() {
  const { preferences } = useDesktopPresentation()
  const canvas = preferences.mode === "canvas"
  const [detailTab, setDetailTab] = useState<
    "general" | "wallpaper" | "effects"
  >("general")
  return (
    <section
      data-desktop-appearance-page
      className="flex min-w-0 flex-col gap-4"
    >
      <Tabs
        value={canvas ? detailTab : "general"}
        onValueChange={(value) => setDetailTab(value as typeof detailTab)}
        className="min-w-0 gap-4"
      >
        <ScrollArea className="w-full min-w-0 pb-1">
          <TabsList
            variant="line"
            aria-label="Appearance categories"
            className="h-auto w-max min-w-full justify-start gap-3"
          >
            <TabsTrigger value="general" className="flex-none shrink-0 px-3">
              General
            </TabsTrigger>
            {canvas ? (
              <>
                <TabsTrigger
                  value="wallpaper"
                  className="flex-none shrink-0 px-3"
                >
                  Wallpaper & surfaces
                </TabsTrigger>
                <TabsTrigger
                  value="effects"
                  className="flex-none shrink-0 px-3"
                >
                  Effects & rendering
                </TabsTrigger>
              </>
            ) : null}
          </TabsList>
          <ScrollBar orientation="horizontal" />
        </ScrollArea>
        <AppearanceGeneral />
        {canvas ? <AppearanceWallpaper /> : null}
        {canvas ? <AppearanceEffects /> : null}
      </Tabs>
      <p className="px-1 text-xs text-muted-foreground">
        Appearance is saved on this Desktop. It does not change runtime
        settings, agent execution or your ChatGPT profile.
      </p>
    </section>
  )
}
