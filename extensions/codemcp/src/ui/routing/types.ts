// The routing facts the summary page and the routing editor tab are drawn from. Types only, shared by the page bundles and the host.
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

/** What one editor tab edits: the ordered models of one kind of work. */
export interface RoutingDraft { refs: RouteRef[] }

/** The facts beside the draft: the saved list of this kind of work and everything that can be chosen. */
export interface RoutingData {
  workload: RoutingWorkload;
  label: string;
  max: number;
  saved: RouteRef[];
  models: RouteModel[];
  notes: Record<string, string>;
}
