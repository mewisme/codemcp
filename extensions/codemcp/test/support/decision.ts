import { expect } from "vitest";
import type { DecisionView } from "../../src/ui/decision-model.js";
import type { PageContext } from "../../src/ui/decision-page.js";

/** A page context with recognisable asset addresses. */
export const pageCtx = (over: Partial<PageContext> = {}): PageContext => ({ cspSource: "vscode-resource:", css: "x.css", icons: "i.css", js: "x.js", nonce: "NONCE123", ...over });

const MODEL = /<script nonce="[^"]*" type="application\/json" id="model">([\s\S]*?)<\/script>/;

/** The model the page renders, read the way the page reads it: the element's text, parsed as JSON. */
export function modelOf(html: string): DecisionView {
  const m = MODEL.exec(html);
  expect(m, "the page carries its model").not.toBeNull();
  return JSON.parse(m![1]!) as DecisionView;
}

/** Every text of the model, for "does the page say this" checks. */
export const said = (html: string): string => JSON.stringify(modelOf(html));

/** The shell around the model: what a browser parses as markup. */
export const shellOf = (html: string): string => html.replace(MODEL, "");

/** The actions the page offers, as the choices it can post. */
export function offered(v: DecisionView): string[] {
  return [...(v.actions.positive ? [v.page === "approval" ? "allowOnce" : "approve"] : []), ...(v.actions.session ? ["allowSession"] : []), "deny"];
}
