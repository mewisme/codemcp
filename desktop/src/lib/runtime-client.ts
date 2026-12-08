import type { SettingResult } from "@/lib/api-types"
import type { canonicalPresentationContract } from "@/lib/operation-presentation.generated"
import type { StatusOverview, Tool, Workspace } from "@/lib/runtime-domain"
import type { ConfigMutationReceipt } from "@/native/protected"

type CanonicalOperation = keyof typeof canonicalPresentationContract.operations

export const sharedRuntimeOperations = [
  "status.overview",
  "doctor.read",
  "version.about",
  "workspace.list",
  "workspace.show",
  "tools.inventory.read",
  "config.list",
  "config.set",
] as const satisfies readonly CanonicalOperation[]

export type RuntimeOperation = (typeof sharedRuntimeOperations)[number]

export type RuntimeOperationMap = {
  "status.overview": { input: undefined; output: StatusOverview }
  "doctor.read": { input: undefined; output: Record<string, unknown> }
  "version.about": { input: undefined; output: Record<string, unknown> }
  "workspace.list": { input: undefined; output: Workspace[] }
  "workspace.show": { input: { ID: string }; output: Workspace }
  "tools.inventory.read": { input: undefined; output: Tool[] }
  "config.list": {
    input: {
      Prefix?: string
      Query?: string
      IncludeCatalog?: boolean
      Offset?: number
      Limit?: number
    }
    output: SettingResult[]
  }
  "config.set": {
    input: {
      Action?: "set" | "unset" | "rotate" | "verify"
      Key: string
      Value?: string
      SecretSource?: string
      ExpectedValue?: string
      CheckExpected?: boolean
    }
    output: SettingResult
  }
}

export type RuntimeOperationInput<K extends RuntimeOperation> =
  RuntimeOperationMap[K]["input"]
export type RuntimeOperationOutput<K extends RuntimeOperation> =
  RuntimeOperationMap[K]["output"]

/** Canonical setting result, or the allowlisted receipt of a protected Desktop mutation. */
export type SettingMutationOutcome = SettingResult | ConfigMutationReceipt

export type SettingMutationOptions = {
  action?: "set" | "unset" | "rotate" | "verify"
  expectedValue?: string
  secretSource?: string
  /** config.json revision captured when the value was rendered (protected Desktop path). */
  expectedRevision?: number
}

export type RuntimeInvokeOptions = { confirmed?: boolean }

export interface RuntimeOperationTransport {
  invoke<K extends RuntimeOperation>(
    operation: K,
    input: RuntimeOperationInput<K>,
    options?: RuntimeInvokeOptions
  ): Promise<RuntimeOperationOutput<K>>
}

export interface RuntimeClient {
  status(): Promise<StatusOverview>
  doctor(): Promise<Record<string, unknown>>
  about(): Promise<Record<string, unknown>>
  workspaces(): Promise<Workspace[]>
  workspace(id: string): Promise<Workspace>
  tools(): Promise<Tool[]>
  settings(options?: {
    prefix?: string
    query?: string
    includeCatalog?: boolean
  }): Promise<SettingResult[]>
  setSetting(
    key: string,
    value: string,
    options?: SettingMutationOptions
  ): Promise<SettingMutationOutcome>
}

export abstract class CanonicalRuntimeClient implements RuntimeClient {
  protected abstract readonly transport: RuntimeOperationTransport

  status() {
    return this.transport.invoke("status.overview", undefined)
  }

  doctor() {
    return this.transport.invoke("doctor.read", undefined)
  }

  about() {
    return this.transport.invoke("version.about", undefined)
  }

  workspaces() {
    return this.transport.invoke("workspace.list", undefined)
  }

  workspace(id: string) {
    return this.transport.invoke("workspace.show", { ID: id })
  }

  tools() {
    return this.transport.invoke("tools.inventory.read", undefined)
  }

  settings(
    options: {
      prefix?: string
      query?: string
      includeCatalog?: boolean
    } = {}
  ) {
    return this.transport.invoke("config.list", {
      Prefix: options.prefix ?? "",
      Query: options.query ?? "",
      IncludeCatalog: options.includeCatalog ?? false,
    })
  }

  setSetting(
    key: string,
    value: string,
    options: SettingMutationOptions = {}
  ): Promise<SettingMutationOutcome> {
    return this.transport.invoke("config.set", {
      Action: options.action ?? "set",
      Key: key,
      Value: value,
      SecretSource: options.secretSource ?? "",
      ExpectedValue: options.expectedValue ?? "",
      CheckExpected: options.expectedValue !== undefined,
    })
  }
}
