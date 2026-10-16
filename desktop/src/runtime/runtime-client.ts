import {
  CanonicalRuntimeClient,
  type RuntimeOperation,
  type RuntimeOperationInput,
  type RuntimeOperationOutput,
  type RuntimeOperationTransport,
} from "@/lib/runtime-client"
import { invokeDesktopRuntimeOperation } from "@/native/operator"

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

  invoke<K extends RuntimeOperation>(
    operation: K,
    input: RuntimeOperationInput<K>,
    options?: { confirmed?: boolean }
  ) {
    if (
      !this.binding?.targetId ||
      this.binding.targetId.trim() !== this.binding.targetId ||
      !Number.isSafeInteger(this.binding.generation) ||
      (this.binding.generation ?? -1) < 0 ||
      !this.binding.runId ||
      this.binding.runId.trim() !== this.binding.runId
    ) {
      return Promise.reject(new Error("Desktop runtime session is not bound"))
    }
    return this.invokeOperation(
      operation,
      input,
      options?.confirmed ?? false,
      this.binding.targetId,
      this.binding.generation,
      this.binding.runId
    )
  }
}

export class DesktopRuntimeClient extends CanonicalRuntimeClient {
  protected readonly transport: RuntimeOperationTransport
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
}

export const desktopRuntimeClient = new DesktopRuntimeClient()
