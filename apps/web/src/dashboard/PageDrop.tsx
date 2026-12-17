import FolderUp from "lucide-solid/icons/folder-up";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { dragHasFiles, droppedFiles } from "../files.ts";
import { useUi } from "./Dashboard.tsx";
import type { DroppedFiles } from "./NewAppDialog.tsx";

/**
 * Files dragged over a page: a full-page target says what a drop does (`title`); a drop hands the files to `onDropped`
 * (folders walked, so their files come along), which opens the deploy dialog with them picked. Drops a dialog handled
 * itself are left alone, and a drop anywhere else never makes the browser navigate away to the file.
 */
export function PageDrop(props: {
  readonly title: string;
  readonly help: string;
  readonly onDropped: (dropped: DroppedFiles) => void;
}) {
  const ui = useUi();
  const [over, setOver] = createSignal(false);
  const [reading, setReading] = createSignal(false);
  let depth = 0;
  /** Bumped by each page drop and when the page goes away: a slow read that finds it changed is stale. */
  let generation = 0;
  const dialogOpen = () => !!document.querySelector('[role="dialog"], [role="alertdialog"]');
  const end = () => {
    depth = 0;
    setOver(false);
  };
  const onEnter = (e: DragEvent) => {
    if (!dragHasFiles(e.dataTransfer) || dialogOpen()) return;
    depth++;
    setOver(true);
  };
  const onLeave = (e: DragEvent) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) setOver(false);
  };
  const onOver = (e: DragEvent) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    const handled = e.defaultPrevented;
    e.preventDefault();
    if (e.dataTransfer && !handled) e.dataTransfer.dropEffect = dialogOpen() ? "none" : "copy";
  };
  const onDrop = (e: DragEvent) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    const handled = e.defaultPrevented;
    e.preventDefault();
    end();
    if (handled || dialogOpen() || reading()) return;
    setReading(true);
    const gen = ++generation;
    const openings = ui.newAppOpenings();
    /**
     * The read is still this page's latest, and nothing has happened in a dialog since: the page is still here (not
     * navigated away), and the deploy dialog wasn't opened (and maybe given other files) in the meantime. Else it's
     * dropped.
     */
    const current = () => gen === generation && ui.newAppOpenings() === openings && !dialogOpen();
    // Read synchronously, here: the drop's items are emptied once this handler returns.
    droppedFiles(e.dataTransfer)
      .then(
        (dropped) => current() && props.onDropped(dropped),
        () => current() && props.onDropped({ files: [], skipped: 0, truncated: false, failed: true }),
      )
      .finally(() => {
        if (gen === generation) setReading(false);
      });
  };
  onMount(() => {
    document.addEventListener("dragenter", onEnter);
    document.addEventListener("dragleave", onLeave);
    document.addEventListener("dragover", onOver);
    document.addEventListener("drop", onDrop);
    document.addEventListener("dragend", end);
  });
  onCleanup(() => {
    generation++;
    document.removeEventListener("dragenter", onEnter);
    document.removeEventListener("dragleave", onLeave);
    document.removeEventListener("dragover", onOver);
    document.removeEventListener("drop", onDrop);
    document.removeEventListener("dragend", end);
  });
  return (
    <>
      <p class="ui-sr-only" role="status">
        {reading() ? "Reading what you dropped…" : ""}
      </p>
      <Show when={over() || reading()}>
        {/* Pointer-only feedback (keyboard and screen-reader users have a button); the status above speaks for it. */}
        <div class="page-drop" aria-hidden="true">
          <div class="page-drop-card">
            <FolderUp size={36} />
            <p class="page-drop-title">{reading() ? "Reading what you dropped…" : props.title}</p>
            <p class="ui-help">{props.help}</p>
          </div>
        </div>
      </Show>
    </>
  );
}
