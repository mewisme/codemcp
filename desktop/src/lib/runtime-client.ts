import type { StatusOverview, Tool, Workspace } from "@/lib/runtime-domain"
import type { canonicalPresentationContract } from "@/lib/operation-presentation.generated"

type CanonicalOperation = keyof typeof canonicalPresentationContract.operations

export const sharedRuntimeOperations = [
  "status.overview",
  "doctor.read",
  "version.about",
  "workspace.list",
  "workspace.show",
  "tools.inventory.read",
] as const satisfies readonly CanonicalOperation[]

export type RuntimeOperation = (typeof sharedRuntimeOperations)[number]

export type RuntimeOperationMap = {
  "status.overview": { input: undefined; output: StatusOverview }
  "doctor.read": { input: undefined; output: Record<string, unknown> }
  "version.about": { input: undefined; output: Record<string, unknown> }
  "workspace.list": { input: undefined; output: Workspace[] }
  "workspace.show": { input: { ID: string }; output: Workspace }
  "tools.inventory.read": { input: undefined; output: Tool[] }
}

export type RuntimeOperationInput<K extends RuntimeOperation> =
  RuntimeOperationMap[K]["input"]
export type RuntimeOperationOutput<K extends RuntimeOperation> =
  RuntimeOperationMap[K]["output"]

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
}
