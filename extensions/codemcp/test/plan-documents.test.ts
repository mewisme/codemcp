import { describe, expect, it } from "vitest";
import { ProtocolError } from "@codemcp/protocol";
import { PlanConflict, PlanDocuments, PlanMissing, pathOfPlan, planIdOfPath } from "../src/ui/plan-documents.js";
import { PLAN_A, fakeStore } from "./support/plans.js";

describe("plan files in the editor", () => {
  it("names a file only by a well-formed plan id", () => {
    expect(planIdOfPath(pathOfPlan(PLAN_A))).toBe(PLAN_A);
    for (const bad of ["/", "/plan-xyz.md", `/${PLAN_A}.txt`, `/sub/${PLAN_A}.md`, `/${PLAN_A}.md/x`, "/plan-0123456789AB.md", "/../plan-0123456789ab.md"]) expect(planIdOfPath(bad), bad).toBeUndefined();
  });

  it("saves on top of the revision the buffer was loaded from, and the next save builds on the one just written", async () => {
    const store = fakeStore();
    const docs = new PlanDocuments(store.call);
    expect((await docs.read(PLAN_A)).revision).toBe(1);
    expect(await docs.write(PLAN_A, "# edited\n")).toEqual({ revision: 2 });
    expect(await docs.write(PLAN_A, "# edited twice\n")).toEqual({ revision: 3 });
    expect(store.calls.filter((c) => c.method === "user_edit").map((c) => c.args["expectedRevision"])).toEqual([1, 2]);
  });

  it("an agent's newer revision makes the save a conflict: nothing is written and what was typed is not touched", async () => {
    const store = fakeStore();
    const docs = new PlanDocuments(store.call);
    await docs.read(PLAN_A);
    store.agentWrites("# the agent's text\n");
    await expect(docs.write(PLAN_A, "# my text\n")).rejects.toBeInstanceOf(PlanConflict);
    // The head is still the agent's revision; the store never saw my text.
    expect((await docs.latest(PLAN_A)).text).toBe("# the agent's text\n");
    expect(store.revision()).toBe(2);
    // The save is still refused after more attempts: only reloading moves the buffer to the new revision.
    await expect(docs.write(PLAN_A, "# my text\n")).rejects.toBeInstanceOf(PlanConflict);
    expect(docs.loadedRevision(PLAN_A)).toBe(1);
    await docs.read(PLAN_A);
    expect(docs.loadedRevision(PLAN_A)).toBe(2);
    expect(await docs.write(PLAN_A, "# merged\n")).toEqual({ revision: 3 });
  });

  it("a comparison reads the latest text without moving what the buffer was loaded from", async () => {
    const store = fakeStore();
    const docs = new PlanDocuments(store.call);
    await docs.read(PLAN_A);
    store.agentWrites("# newer\n");
    expect((await docs.latest(PLAN_A)).revision).toBe(2);
    expect(docs.loadedRevision(PLAN_A)).toBe(1);
  });

  it("a buffer that was never read cannot save, and a closed file forgets its revision", async () => {
    const store = fakeStore();
    const docs = new PlanDocuments(store.call);
    await expect(docs.write(PLAN_A, "x")).rejects.toBeInstanceOf(PlanConflict);
    expect(store.calls.some((c) => c.method === "user_edit")).toBe(false);
    await docs.read(PLAN_A);
    docs.forget(PLAN_A);
    await expect(docs.write(PLAN_A, "x")).rejects.toBeInstanceOf(PlanConflict);
  });

  it("a restored buffer saves only on top of the revision it was compared with", async () => {
    const store = fakeStore();
    const docs = new PlanDocuments(store.call);
    // After a window reload the editor has the text, but nothing was read through this instance.
    await expect(docs.write(PLAN_A, "# mine\n")).rejects.toMatchObject({ loadedRevision: undefined });
    await expect(docs.writeOnCompared(PLAN_A, "# mine\n")).rejects.toBeInstanceOf(PlanConflict);
    await docs.latest(PLAN_A);
    store.agentWrites("# newer than the comparison\n");
    await expect(docs.writeOnCompared(PLAN_A, "# mine\n")).rejects.toBeInstanceOf(PlanConflict);
    expect(store.revision()).toBe(2);
    await docs.latest(PLAN_A);
    // Comparing alone does not let an ordinary save through.
    await expect(docs.write(PLAN_A, "# mine\n")).rejects.toBeInstanceOf(PlanConflict);
    expect(await docs.writeOnCompared(PLAN_A, "# mine\n")).toEqual({ revision: 3 });
    expect(await docs.write(PLAN_A, "# mine, again\n")).toEqual({ revision: 4 });
  });

  it("saving an archived plan or past a limit gives the store's reason, not a conflict", async () => {
    for (const reason of ["the plan is archived; restore it first", "revision limit reached; archive or start a new plan"]) {
      const docs = new PlanDocuments((method) => (method === "user_edit" ? Promise.reject(new ProtocolError("Conflict", reason)) : fakeStore().call("read", {})));
      await docs.read(PLAN_A);
      await expect(docs.write(PLAN_A, "x")).rejects.toThrow(reason);
      await expect(docs.write(PLAN_A, "x")).rejects.not.toBeInstanceOf(PlanConflict);
    }
  });

  it("stat reports the head revision's time and size so the editor notices a newer revision by itself", async () => {
    const store = fakeStore({ body: "héllo\n" });
    const docs = new PlanDocuments(store.call);
    const before = await docs.stat(PLAN_A);
    expect(before.size).toBe(Buffer.byteLength("héllo\n", "utf8"));
    store.agentWrites("héllo, longer\n");
    const after = await docs.stat(PLAN_A);
    expect(after.mtime).toBeGreaterThan(before.mtime);
    expect(after.size).toBeGreaterThan(before.size);
  });

  it("an unknown plan is a missing file; any other failure is passed on", async () => {
    const docs = new PlanDocuments(() => Promise.reject(new ProtocolError("InvalidRequest", "unknown plan")));
    await expect(docs.read(PLAN_A)).rejects.toBeInstanceOf(PlanMissing);
    const down = new PlanDocuments(() => Promise.reject(new ProtocolError("TransportUnavailable", "host gone")));
    await expect(down.read(PLAN_A)).rejects.toMatchObject({ code: "TransportUnavailable" });
  });

  it("a failure of the store other than a conflict is not reported as one", async () => {
    const docs = new PlanDocuments((method) => (method === "user_edit" ? Promise.reject(new ProtocolError("InvalidRequest", "no change")) : Promise.resolve(fakeStore().call("read", {}))));
    await docs.read(PLAN_A);
    await expect(docs.write(PLAN_A, "x")).rejects.toMatchObject({ code: "InvalidRequest" });
  });
});
