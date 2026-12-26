import type * as React from "react";

/**
 * The page is a webview with forms switched off (`enableForms: false`), so the browser never fires `submit`: a form's button
 * calls its handler directly and this gives its text fields the Enter key. Choice controls keep their own Enter behaviour.
 */
export const enterSubmits = (submit: () => void) => (e: React.KeyboardEvent): void => {
  if (e.key !== "Enter" || e.nativeEvent.isComposing || !(e.target instanceof HTMLInputElement) || e.target.type === "radio" || e.target.type === "checkbox") return;
  e.preventDefault();
  submit();
};
