import {
  CanonicalRuntimeClient,
  type RuntimeOperation,
  type RuntimeOperationInput,
  type RuntimeOperationOutput,
  type RuntimeOperationTransport,
} from "@/lib/runtime-client"

import { invokeDesktopRuntimeOperation } from "./native"

export type DesktopRuntimeInvoke = <K extends RuntimeOperation>(
  operation: K,
  input: RuntimeOperationInput<K>,
  confirmed?: boolean
) => Promise<RuntimeOperationOutput<K>>

export class DesktopRuntimeTransport implements RuntimeOperationTransport {
  private readonly invokeOperation: DesktopRuntimeInvoke

  constructor(
    invokeOperation: DesktopRuntimeInvoke = invokeDesktopRuntimeOperation
  ) {
    this.invokeOperation = invokeOperation
  }

  invoke<K extends RuntimeOperation>(
    operation: K,
    input: RuntimeOperationInput<K>,
    options?: { confirmed?: boolean }
  ) {
    return this.invokeOperation(operation, input, options?.confirmed ?? false)
  }
}

export class DesktopRuntimeClient extends CanonicalRuntimeClient {
  protected readonly transport: RuntimeOperationTransport

  constructor(
    invokeOperation: DesktopRuntimeInvoke = invokeDesktopRuntimeOperation
  ) {
    super()
    this.transport = new DesktopRuntimeTransport(invokeOperation)
  }
}

export const desktopRuntimeClient = new DesktopRuntimeClient()
