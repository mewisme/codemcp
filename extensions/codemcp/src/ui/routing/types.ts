// What the host sends the routing editor and what the page may answer. Types only, shared by the page bundle and the host.
import type { RouteModel, RouteRef } from "./draft.js";

export type RoutingWorkload = "light" | "coding" | "reasoning" | "multimodal";

export interface RoutingView {
  /** The saved policy's revision; a save built on another one is refused. */
  revision: number;
  /** The most models one kind of work may list. */
  max: number;
  workloads: { id: RoutingWorkload; label: string }[];
  saved: Record<RoutingWorkload, RouteRef[]>;
  models: RouteModel[];
  /** Why a model cannot run at the moment, by `routeKey`; absent when it can. */
  notes: Record<string, string>;
}

export type RoutingMessage =
  | { type: "routing.save"; workload: RoutingWorkload; revision: number; refs: RouteRef[] }
  | { type: "routing.sync" };

export interface RoutingResult {
  type: "routing.result";
  /** `synced` answers `routing.sync`; the rest answer `routing.save`. */
  outcome: "saved" | "conflict" | "failed" | "synced";
  workload?: RoutingWorkload;
  text: string;
}
