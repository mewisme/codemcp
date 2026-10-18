import type { SettingResult } from "@/lib/api-types"
import {
  CanonicalRuntimeClient,
  type RuntimeOperation,
  type RuntimeOperationInput,
  type RuntimeOperationOutput,
  type RuntimeOperationTransport,
} from "@/lib/runtime-client"
import { invokeDesktopRuntimeOperation } from "@/native/operator"

import {
  type StatusSyncQuery,
  type StatusSyncResponse,
  validateStatusSyncResponse,
} from "./status-sync"

export type DesktopRuntimeInvoke = <K extends RuntimeOperation>(
  operation: K,
  input: RuntimeOperationInput<K>,
  confirmed?: boolean,
  targetId?: string,
  generation?: number,
  runId?: string
) => Promise<RuntimeOperationOutput<K>>

export type DesktopRuntimeBinding = Readonly<{
  targetId: string
  generation?: number
  runId?: string
}>

export class DesktopRuntimeTransport implements RuntimeOperationTransport {
  private readonly invokeOperation: DesktopRuntimeInvoke
  private readonly binding?: DesktopRuntimeBinding

  constructor(
    invokeOperation: DesktopRuntimeInvoke = invokeDesktopRuntimeOperation,
    binding?: DesktopRuntimeBinding
  ) {
    this.invokeOperation = invokeOperation
    this.binding = binding
  }

  requireBinding(): DesktopRuntimeBinding & {
    generation: number
    runId: string
  } {
    if (
      !this.binding?.targetId ||
      this.binding.targetId.trim() !== this.binding.targetId ||
      !Number.isSafeInteger(this.binding.generation) ||
      (this.binding.generation ?? -1) < 0 ||
      !this.binding.runId ||
      this.binding.runId.trim() !== this.binding.runId
    ) {
      throw new Error("Desktop runtime session is not bound")
    }
    return this.binding as DesktopRuntimeBinding & {
      generation: number
      runId: string
    }
  }

  invoke<K extends RuntimeOperation>(
    operation: K,
    input: RuntimeOperationInput<K>,
    options?: { confirmed?: boolean }
  ) {
    let binding: ReturnType<DesktopRuntimeTransport["requireBinding"]>
    try {
      binding = this.requireBinding()
    } catch (error) {
      return Promise.reject(error)
    }
    return this.invokeOperation(
      operation,
      input,
      options?.confirmed ?? false,
      binding.targetId,
      binding.generation,
      binding.runId
    )
  }
}

export class DesktopRuntimeClient extends CanonicalRuntimeClient {
  protected readonly transport: DesktopRuntimeTransport
  private readonly invokeOperation: DesktopRuntimeInvoke

  constructor(
    invokeOperation: DesktopRuntimeInvoke = invokeDesktopRuntimeOperation,
    binding?: DesktopRuntimeBinding
  ) {
    super()
    this.invokeOperation = invokeOperation
    this.transport = new DesktopRuntimeTransport(invokeOperation, binding)
  }

  withBinding(binding: DesktopRuntimeBinding) {
    return new DesktopRuntimeClient(this.invokeOperation, binding)
  }

  override async settings(
    options: { prefix?: string; query?: string; includeCatalog?: boolean } = {}
  ): Promise<SettingResult[]> {
    const results: SettingResult[] = []
    const limit = 8
    for (let offset = 0; offset < 4096; offset += limit) {
      const page = await this.transport.invoke("config.list", {
        Prefix: options.prefix ?? "",
        Query: options.query ?? "",
        IncludeCatalog: options.includeCatalog ?? false,
        Offset: offset,
        Limit: limit,
      })
      if (!Array.isArray(page) || page.length > limit) {
        throw new Error("Go config inventory returned an invalid page")
      }
      results.push(...page)
      if (page.length < limit) return results
    }
    throw new Error("Go config inventory exceeded bounded pagination")
  }

  async syncStatus(query: StatusSyncQuery = {}): Promise<StatusSyncResponse> {
    const binding = this.transport.requireBinding()
    const response = await invokeDesktopRuntimeOperation<StatusSyncResponse>(
      "runtime.status.sync",
      query,
      false,
      binding.targetId,
      binding.generation,
      binding.runId
    )
    return validateStatusSyncResponse(response, binding.runId)
  }
}

export const desktopRuntimeClient = new DesktopRuntimeClient()
