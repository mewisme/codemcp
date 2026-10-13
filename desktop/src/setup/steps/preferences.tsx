import { useTheme } from "@/components/layout/theme-provider"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"

export function PreferencesStep() {
  const { theme, setTheme } = useTheme()
  return (
    <Card>
      <CardHeader>
        <CardTitle>Desktop preferences</CardTitle>
        <CardDescription>
          Preferences are launcher-local UI state and can be changed later.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Field>
          <FieldLabel>Appearance</FieldLabel>
          <Select
            value={theme}
            onValueChange={(value) => {
              if (value === "light" || value === "dark" || value === "system")
                setTheme(value)
            }}
          >
            <SelectTrigger className="w-full sm:w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="system">System</SelectItem>
              <SelectItem value="light">Light</SelectItem>
              <SelectItem value="dark">Dark</SelectItem>
            </SelectContent>
          </Select>
          <FieldDescription>
            Appearance may use browser storage; setup/session secrets never do.
          </FieldDescription>
        </Field>
      </CardContent>
    </Card>
  )
}
