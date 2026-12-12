/** Writes to the clipboard; rejects when the browser has none (an insecure page) or refuses. */
export function writeClipboard(text: string): Promise<void> {
  return Promise.resolve().then(() => {
    if (!navigator.clipboard?.writeText) throw new Error("This browser can't copy from this page.");
    return navigator.clipboard.writeText(text);
  });
}
