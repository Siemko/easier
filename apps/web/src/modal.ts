import { createEffect, onCleanup } from "solid-js";

/** Calls `close` when Escape is pressed on `target`; returns a function that removes the listener. */
export function listenForEscape(target: EventTarget, close: () => void): () => void {
  const onKey = (e: Event) => {
    if ((e as KeyboardEvent).key === "Escape" && !e.defaultPrevented) close();
  };
  target.addEventListener("keydown", onKey);
  return () => target.removeEventListener("keydown", onKey);
}

/** While `isOpen()` is truthy, Escape anywhere on the page calls `close`. */
export function closeOnEscape(isOpen: () => unknown, close: () => void): void {
  createEffect(() => {
    if (!isOpen()) return;
    onCleanup(listenForEscape(document, close));
  });
}
