import { api } from "@/lib/api"
import {
  CanonicalRuntimeClient,
  type RuntimeOperation,
  type RuntimeOperationInput,
  type RuntimeOperationOutput,
  type RuntimeOperationTransport,
} from "@/lib/runtime-client"

type AdminRequest = <T>(path: string, init?: RequestInit) => Promise<T>

export class AdminHTTPTransport implements RuntimeOperationTransport {
  private readonly request: AdminRequest

  constructor(request: AdminRequest = api) {
    this.request = request
  }

  invoke<K extends RuntimeOperation>(
    operation: K,
    input: RuntimeOperationInput<K>
  ): Promise<RuntimeOperationOutput<K>> {
    switch (operation) {
      case "status.overview":
        return this.request("/api/status", { method: "GET" }) as Promise<
          RuntimeOperationOutput<K>
        >
      case "doctor.read":
        return this.request("/api/doctor", { method: "GET" }) as Promise<
          RuntimeOperationOutput<K>
        >
      case "version.about":
        return this.request("/api/about", { method: "GET" }) as Promise<
          RuntimeOperationOutput<K>
        >
      case "workspace.list":
        return this.request("/api/workspaces", { method: "GET" }) as Promise<
          RuntimeOperationOutput<K>
        >
      case "workspace.show": {
        const id = (input as RuntimeOperationInput<"workspace.show">).ID
        return this.request(`/api/workspaces/${encodeURIComponent(id)}`, {
          method: "GET",
        }) as Promise<RuntimeOperationOutput<K>>
      }
      case "tools.inventory.read":
        return this.request("/api/tools", { method: "GET" }) as Promise<
          RuntimeOperationOutput<K>
        >
      case "config.list": {
        const configInput = input as RuntimeOperationInput<"config.list">
        const query = new URLSearchParams()
        if (configInput.Prefix) query.set("prefix", configInput.Prefix)
        if (configInput.Query) query.set("query", configInput.Query)
        if (configInput.IncludeCatalog) query.set("catalog", "true")
        return this.request(`/api/settings${query.size ? `?${query}` : ""}`, {
          method: "GET",
        }) as Promise<RuntimeOperationOutput<K>>
      }
      case "config.set": {
        const configInput = input as RuntimeOperationInput<"config.set">
        const { Key, ...body } = configInput
        return this.request(`/api/settings/${encodeURIComponent(Key)}`, {
          method: "PUT",
          body: JSON.stringify(body),
        }) as Promise<RuntimeOperationOutput<K>>
      }
    }
  }
}

export class AdminHTTPClient extends CanonicalRuntimeClient {
  protected readonly transport: RuntimeOperationTransport

  constructor(request: AdminRequest = api) {
    super()
    this.transport = new AdminHTTPTransport(request)
  }
}

export const adminRuntimeClient = new AdminHTTPClient()
