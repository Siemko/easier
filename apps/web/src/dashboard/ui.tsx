/**
 * The dashboard's UI kit: thin, styled wrappers over Kobalte's accessible primitives (focus management, ARIA roles,
 * keyboard handling) plus a few plain building blocks. Styles live in dashboard.css under the `ui-` prefix.
 */
// Namespace imports on purpose: in Kobalte 0.13 `AlertDialog` is built with Object.assign on the shared dialog root,
// which turns `Dialog.Content` into an alertdialog. The modules' named exports are not affected.
import * as AlertDialog from "@kobalte/core/alert-dialog";
import * as Dialog from "@kobalte/core/dialog";
import * as Popover from "@kobalte/core/popover";
import { TextField } from "@kobalte/core/text-field";
import { Toast, toaster } from "@kobalte/core/toast";
import Check from "lucide-solid/icons/check";
import Copy from "lucide-solid/icons/copy";
import Info from "lucide-solid/icons/info";
import X from "lucide-solid/icons/x";
import { writeClipboard } from "../clipboard.ts";
import { createComputed, createSignal, createUniqueId, type JSX, on, onCleanup, Show, splitProps } from "solid-js";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

export function buttonClass(variant: ButtonVariant = "secondary", size: "sm" | "md" = "md", extra = ""): string {
  return `ui-btn ui-btn-${variant} ui-btn-${size} ${extra}`.trim();
}

export function Button(
  props: JSX.ButtonHTMLAttributes<HTMLButtonElement> & { readonly variant?: ButtonVariant; readonly size?: "sm" | "md" },
) {
  const [local, rest] = splitProps(props, ["variant", "size", "class", "type"]);
  return (
    <button type={local.type ?? "button"} class={buttonClass(local.variant, local.size, local.class ?? "")} {...rest} />
  );
}

/** An icon-only button: `label` is its accessible name and its tooltip. */
export function IconButton(
  props: JSX.ButtonHTMLAttributes<HTMLButtonElement> & { readonly label: string; readonly variant?: ButtonVariant },
) {
  const [local, rest] = splitProps(props, ["label", "variant", "class", "children"]);
  return (
    <button
      type="button"
      aria-label={local.label}
      title={local.label}
      class={`ui-icon-btn ui-btn-${local.variant ?? "ghost"} ${local.class ?? ""}`}
      {...rest}
    >
      {local.children}
    </button>
  );
}

/** A labelled text input with optional description and error, wired up with the right ARIA attributes. */
export function Field(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly description?: JSX.Element;
  readonly error?: string;
  readonly placeholder?: string;
  readonly type?: string;
  readonly required?: boolean;
  readonly autocomplete?: string;
  readonly mono?: boolean;
  readonly hideLabel?: boolean;
  readonly class?: string;
  readonly inputClass?: string;
  readonly readOnly?: boolean;
  readonly ref?: (el: HTMLInputElement) => void;
}) {
  return (
    <TextField
      class={`ui-field ${props.class ?? ""}`}
      value={props.value}
      onChange={props.onChange}
      validationState={props.error ? "invalid" : "valid"}
      required={props.required}
      readOnly={props.readOnly}
    >
      <TextField.Label class={props.hideLabel ? "ui-sr-only" : "ui-label"}>{props.label}</TextField.Label>
      <TextField.Input
        ref={props.ref}
        class={`ui-input ${props.mono ? "ui-mono" : ""} ${props.inputClass ?? ""}`}
        type={props.type ?? "text"}
        placeholder={props.placeholder}
        autocomplete={props.autocomplete ?? "off"}
        spellcheck={false}
      />
      <Show when={props.description}>
        <TextField.Description class="ui-help">{props.description}</TextField.Description>
      </Show>
      <TextField.ErrorMessage class="ui-error">{props.error}</TextField.ErrorMessage>
    </TextField>
  );
}

/** A labelled native select: fully accessible on every platform, styled to match. */
export function SelectField<T extends string>(props: {
  readonly label: string;
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly hideLabel?: boolean;
  readonly class?: string;
  readonly description?: string;
}) {
  const id = `sel-${createUniqueId()}`;
  return (
    <div class={`ui-field ${props.class ?? ""}`}>
      <label for={id} class={props.hideLabel ? "ui-sr-only" : "ui-label"}>
        {props.label}
      </label>
      <select
        id={id}
        class="ui-input ui-select"
        value={props.value}
        aria-describedby={props.description ? `${id}-d` : undefined}
        onChange={(e) => props.onChange(e.currentTarget.value as T)}
      >
        {props.options.map((o) => (
          <option value={o.value}>{o.label}</option>
        ))}
      </select>
      <Show when={props.description}>
        <p id={`${id}-d`} class="ui-help">
          {props.description}
        </p>
      </Show>
    </div>
  );
}

/**
 * Remembers what had focus when a dialog opened, and gives it back when the dialog closes (WCAG 2.4.3). Kobalte's own
 * restore is unreliable for dialogs opened with the mouse and no Dialog.Trigger, which can leave focus on <body>.
 * If the opener is gone by then (a menu item, a deleted row), focus goes to the menu's trigger, else the page heading.
 * If the dialog closed because the page changed, focus goes to the new page's heading.
 */
function createFocusReturn() {
  let opener: HTMLElement | null = null;
  let fallback: HTMLElement | null = null;
  let page = "";
  return {
    capture(from: Element | null = document.activeElement) {
      opener = from instanceof HTMLElement && from !== document.body ? from : null;
      const menu = opener?.closest<HTMLElement>('[role="menu"]');
      const triggerId = menu?.getAttribute("aria-labelledby");
      fallback = triggerId ? document.getElementById(triggerId) : null;
      page = window.location.pathname;
    },
    /** Moves focus back; returns false when there was nowhere sensible to go. */
    restore(preferred?: HTMLElement | null): boolean {
      const samePage = window.location.pathname === page;
      const el =
        (samePage ? [preferred, opener, fallback].find((e) => e?.isConnected) : undefined) ??
        document.querySelector<HTMLElement>("#main [data-page-title]") ??
        document.querySelector<HTMLElement>("#main");
      opener = fallback = null;
      el?.focus();
      return !!el;
    },
  };
}

/** A modal dialog: focus-trapped, Escape and outside click close it, focus returns to whatever opened it. */
export function Modal(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: JSX.Element;
  readonly description?: JSX.Element;
  readonly children: JSX.Element;
  readonly footer?: JSX.Element;
  readonly size?: "md" | "lg";
  /** Where focus goes when the dialog closes; by default, what had focus when it opened. */
  readonly returnFocusTo?: () => HTMLElement | null | undefined;
}) {
  const focus = createFocusReturn();
  // Synchronously on open, before the dialog mounts and moves focus inside.
  createComputed(on(() => props.open, (open) => open && focus.capture()));
  return (
    <Dialog.Root open={props.open} onOpenChange={props.onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay class="ui-overlay" />
        <div class="ui-dialog-positioner">
          <Dialog.Content
            class={`ui-dialog ui-dialog-${props.size ?? "md"}`}
            onCloseAutoFocus={(e) => {
              if (focus.restore(props.returnFocusTo?.())) e.preventDefault();
            }}
          >
            <header class="ui-dialog-head">
              <div>
                <Dialog.Title class="ui-dialog-title">{props.title}</Dialog.Title>
                <Show when={props.description}>
                  <Dialog.Description class="ui-dialog-desc">{props.description}</Dialog.Description>
                </Show>
              </div>
              <Dialog.CloseButton class="ui-icon-btn ui-btn-ghost" aria-label="Close">
                <X size={18} aria-hidden="true" />
              </Dialog.CloseButton>
            </header>
            <div class="ui-dialog-body">{props.children}</div>
            <Show when={props.footer}>
              <footer class="ui-dialog-foot">{props.footer}</footer>
            </Show>
          </Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** The element that opened a dialog: the clicked control, or whatever had focus. */
export function openerOf(from?: Event | HTMLElement | null): HTMLElement | null {
  if (from instanceof Event) return from.currentTarget instanceof HTMLElement ? from.currentTarget : null;
  return from ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
}

export interface ConfirmRequest {
  readonly title: string;
  readonly body: JSX.Element;
  readonly confirmLabel: string;
  readonly destructive?: boolean;
  readonly onConfirm: () => Promise<void> | void;
}

/**
 * One app-wide confirmation dialog (alertdialog role), replacing window.confirm. `onConfirm` must act on what was
 * shown when the dialog opened (capture ids and names then, not reactive props read later).
 */
export function createConfirm() {
  const [request, setRequest] = createSignal<ConfirmRequest | null>(null);
  const [busy, setBusy] = createSignal(false);
  // `request` keeps the last content while the dialog animates out; `open` drives visibility.
  const [open, setOpen] = createSignal(false);
  const focus = createFocusReturn();
  const confirm = (r: ConfirmRequest) => {
    focus.capture();
    setRequest(r);
    setOpen(true);
  };
  /** Closes it without confirming (on navigation, say). An action already running keeps going. */
  const close = () => setOpen(false);
  const view = () => (
    <AlertDialog.Root open={open()} onOpenChange={(next) => !next && !busy() && setOpen(false)}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay class="ui-overlay" />
        <div class="ui-dialog-positioner">
          <AlertDialog.Content
            class="ui-dialog ui-dialog-sm"
            onCloseAutoFocus={(e) => {
              if (focus.restore()) e.preventDefault();
            }}
          >
            <header class="ui-dialog-head">
              <AlertDialog.Title class="ui-dialog-title">{request()?.title}</AlertDialog.Title>
            </header>
            <AlertDialog.Description as="div" class="ui-dialog-body ui-dialog-desc">
              {request()?.body}
            </AlertDialog.Description>
            <footer class="ui-dialog-foot">
              {/* A plain button: Kobalte's CloseButton would announce itself as "Dismiss", not "Cancel". */}
              <Button variant="secondary" disabled={busy()} onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button
                variant={request()?.destructive ? "danger" : "primary"}
                disabled={busy()}
                onClick={async () => {
                  const r = request();
                  if (!r) return;
                  setBusy(true);
                  try {
                    await r.onConfirm();
                  } finally {
                    setBusy(false);
                    setOpen(false);
                  }
                }}
              >
                {busy() ? "Working…" : request()?.confirmLabel}
              </Button>
            </footer>
          </AlertDialog.Content>
        </div>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
  return { confirm, close, view };
}

// ── Toasts: a live region instead of banners that push the page around. Confirmations are announced politely and
// fade; errors are announced assertively and stay until dismissed. ──

type ToastTone = "ok" | "err" | "info";

/** A link a toast offers (e.g. "Upgrade to Pro" on a plan-limit refusal). */
export interface ToastAction {
  readonly label: string;
  readonly href: string;
}

function toastView(tone: ToastTone, title: string, description?: string, action?: ToastAction) {
  return (props: { toastId: number }) => (
    <Toast
      as="div"
      toastId={props.toastId}
      class={`ui-toast ui-toast-${tone}`}
      priority={tone === "err" ? "high" : "low"}
      persistent={tone === "err"}
      duration={5000}
    >
      <div class="ui-toast-text">
        <Toast.Title class="ui-toast-title">{title}</Toast.Title>
        <Show when={description}>
          <Toast.Description class="ui-toast-desc">{description}</Toast.Description>
        </Show>
        <Show when={action}>
          {(a) => (
            <a class={buttonClass("primary", "sm", "ui-toast-action")} href={a().href}>
              {a().label}
            </a>
          )}
        </Show>
      </div>
      <Toast.CloseButton class="ui-icon-btn ui-btn-ghost" aria-label="Dismiss notification">
        <X size={16} aria-hidden="true" />
      </Toast.CloseButton>
    </Toast>
  );
}

export const notify = {
  ok: (title: string, description?: string) => toaster.show(toastView("ok", title, description)),
  err: (title: string, description?: string, action?: ToastAction) =>
    toaster.show(toastView("err", title, description, action)),
  info: (title: string, description?: string) => toaster.show(toastView("info", title, description)),
  update: (id: number, tone: ToastTone, title: string, description?: string) =>
    toaster.update(id, toastView(tone, title, description)),
};

export function ToastRegion() {
  return (
    <Toast.Region class="ui-toast-region" aria-label="Notifications" limit={4} swipeDirection="right">
      <Toast.List as="div" class="ui-toast-list" />
    </Toast.Region>
  );
}

// ── Small display pieces ──

const COPY_FAILED = "Your browser blocked copying. Select the text and copy it yourself.";

export function copyToClipboard(text: string, what: string): void {
  writeClipboard(text).then(
    () => notify.ok(`Copied ${what}`),
    () => notify.err(`Could not copy ${what}`, COPY_FAILED),
  );
}

/** A copy button that confirms in place (and through the live region) without moving focus; a failure says so. */
export function CopyButton(props: {
  readonly text: string;
  readonly what: string;
  readonly variant?: ButtonVariant;
  /** Visible label, e.g. "Copy link" (default "Copy"). */
  readonly label?: string;
}) {
  const [result, setResult] = createSignal<"copied" | "failed" | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const show = (r: "copied" | "failed") => {
    setResult(r);
    clearTimeout(timer);
    timer = setTimeout(() => setResult(null), r === "copied" ? 1600 : 4000);
  };
  return (
    <Button
      variant={props.variant ?? "secondary"}
      size="sm"
      onClick={() => {
        writeClipboard(props.text).then(
          () => show("copied"),
          () => {
            show("failed");
            notify.err(`Could not copy ${props.what}`, COPY_FAILED);
          },
        );
      }}
      aria-label={props.label ? undefined : `Copy ${props.what}`}
    >
      <Show when={result() === "copied"} fallback={<Copy size={14} aria-hidden="true" />}>
        <Check size={14} aria-hidden="true" />
      </Show>
      <span aria-live="polite">
        {result() === "copied" ? "Copied" : result() === "failed" ? "Not copied" : (props.label ?? "Copy")}
      </span>
    </Button>
  );
}

/** A read-only snippet with a copy button. */
export function CodeLine(props: { readonly code: string; readonly what: string; readonly label?: string }) {
  return (
    <div class="ui-codeline">
      <code aria-label={props.label}>{props.code}</code>
      <CopyButton text={props.code} what={props.what} variant="ghost" />
    </div>
  );
}

/**
 * A small ⓘ button with a short explanation, for details that would clutter the page if always shown. A mouse shows it
 * while hovering; a click, tap or Enter keeps it open until Escape, a click elsewhere or another click on it. Focus
 * stays on the button: the explanation is the button's popover, not a place to go.
 */
export function InfoTip(props: { readonly label: string; readonly children: JSX.Element }) {
  const [open, setOpen] = createSignal(false);
  // "hover": opened by the mouse resting on it (closes when it leaves); "click": kept open.
  let source: "hover" | "click" | null = null;
  let clicked = false;
  const show = (how: "hover" | "click") => {
    source = how;
    setOpen(true);
  };
  const hide = () => {
    source = null;
    setOpen(false);
  };
  return (
    <Popover.Root
      open={open()}
      onOpenChange={(next) => {
        // A click on the button while the hover shows it keeps it open, instead of toggling it away.
        if (!next && clicked && source === "hover") show("click");
        else if (next) show("click");
        else hide();
        clicked = false;
      }}
      placement="bottom-start"
      gutter={6}
    >
      <Popover.Trigger
        class="ui-infotip"
        aria-label={props.label}
        onClick={(e: MouseEvent) => {
          clicked = true;
          // Clicked while the hover shows it, the browser doesn't focus the button: Escape must still land back here.
          (e.currentTarget as HTMLElement).focus();
        }}
        onPointerEnter={(e: PointerEvent) => {
          if (e.pointerType === "mouse" && !open()) show("hover");
        }}
        onPointerLeave={(e: PointerEvent) => {
          if (e.pointerType === "mouse" && source === "hover") hide();
        }}
      >
        <Info size={14} aria-hidden="true" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          class="ui-infotip-content"
          aria-label={props.label}
          onOpenAutoFocus={(e: Event) => e.preventDefault()}
          onCloseAutoFocus={(e: Event) => e.preventDefault()}
        >
          <Popover.Description>{props.children}</Popover.Description>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export type Tone = "ok" | "warn" | "err" | "muted" | "pink";

export function StatusDot(props: { readonly tone: Tone; readonly label: string; readonly pulse?: boolean }) {
  return (
    <span class={`ui-status ui-status-${props.tone}`}>
      <span class={`ui-dot ${props.pulse ? "ui-dot-pulse" : ""}`} aria-hidden="true" />
      {props.label}
    </span>
  );
}

export function Badge(props: { readonly children: JSX.Element; readonly tone?: Tone; readonly title?: string }) {
  return (
    <span class={`ui-badge ui-badge-${props.tone ?? "muted"}`} title={props.title}>
      {props.children}
    </span>
  );
}

/**
 * A part of a page whose data failed to load: says so, with a Retry, instead of passing off missing data as empty.
 * `children` render once the data loaded at least once (they show the last data while a later refresh fails).
 */
export function LoadPanel(props: {
  readonly what: string;
  readonly error: string | null | undefined;
  readonly loaded: boolean;
  readonly onRetry: () => Promise<unknown>;
  readonly children: JSX.Element;
}) {
  const [retrying, setRetrying] = createSignal(false);
  let callout: HTMLDivElement | undefined;
  const retry = async () => {
    const panel =
      callout?.closest<HTMLElement>('[role="tabpanel"]') ?? document.querySelector<HTMLElement>("#main [data-page-title]");
    setRetrying(true);
    try {
      await props.onRetry();
    } finally {
      setRetrying(false);
    }
    // The callout (and its Retry button) is gone once the data loaded: keep focus nearby instead of on <body>.
    if (!callout?.isConnected && document.activeElement === document.body) panel?.focus();
  };
  return (
    <>
      <Show when={props.error}>
        {(message) => (
          <Callout
            ref={(el) => (callout = el)}
            tone="err"
            role="alert"
            title={`Couldn't load ${props.what}`}
            actions={
              <Button size="sm" disabled={retrying()} onClick={() => void retry()}>
                {retrying() ? "Retrying…" : "Retry"}
              </Button>
            }
          >
            <p>
              {message()}
              {props.loaded ? " Showing what we loaded before." : ""}
            </p>
          </Callout>
        )}
      </Show>
      <Show when={props.loaded}>{props.children}</Show>
    </>
  );
}

export function Callout(props: {
  readonly tone: "info" | "err" | "pink";
  readonly title?: JSX.Element;
  readonly children?: JSX.Element;
  readonly actions?: JSX.Element;
  readonly role?: "status" | "alert";
  readonly ref?: (el: HTMLDivElement) => void;
}) {
  return (
    <div ref={props.ref} class={`ui-callout ui-callout-${props.tone}`} role={props.role}>
      <div class="ui-callout-text">
        <Show when={props.title}>
          <div class="ui-callout-title">{props.title}</div>
        </Show>
        {props.children}
      </div>
      <Show when={props.actions}>
        <div class="ui-callout-actions">{props.actions}</div>
      </Show>
    </div>
  );
}

export function EmptyState(props: {
  readonly icon?: JSX.Element;
  readonly title: string;
  readonly children?: JSX.Element;
  readonly actions?: JSX.Element;
}) {
  return (
    <div class="ui-empty">
      <Show when={props.icon}>
        <div class="ui-empty-icon" aria-hidden="true">
          {props.icon}
        </div>
      </Show>
      <h2 class="ui-empty-title">{props.title}</h2>
      <Show when={props.children}>
        <div class="ui-empty-body">{props.children}</div>
      </Show>
      <Show when={props.actions}>
        <div class="ui-empty-actions">{props.actions}</div>
      </Show>
    </div>
  );
}

export function PageHeader(props: {
  readonly title: JSX.Element;
  readonly description?: JSX.Element;
  readonly actions?: JSX.Element;
  readonly eyebrow?: JSX.Element;
}) {
  return (
    <header class="ui-page-head">
      <div class="ui-page-head-text">
        <Show when={props.eyebrow}>{props.eyebrow}</Show>
        <h1 class="ui-page-title" tabindex="-1" data-page-title>
          {props.title}
        </h1>
        <Show when={props.description}>
          <p class="ui-page-desc">{props.description}</p>
        </Show>
      </div>
      <Show when={props.actions}>
        <div class="ui-page-actions">{props.actions}</div>
      </Show>
    </header>
  );
}

export function Card(props: {
  readonly children: JSX.Element;
  readonly class?: string;
  readonly title?: JSX.Element;
  readonly actions?: JSX.Element;
  readonly id?: string;
}) {
  return (
    <section id={props.id} class={`ui-card ${props.class ?? ""}`}>
      <Show when={props.title || props.actions}>
        <div class="ui-card-head">
          <h2 class="ui-card-title">{props.title}</h2>
          <Show when={props.actions}>
            <div class="ui-card-actions">{props.actions}</div>
          </Show>
        </div>
      </Show>
      {props.children}
    </section>
  );
}

export function Spinner(props: { readonly label?: string }) {
  return (
    <span class="ui-spinner-wrap" role="status">
      <span class="ui-spinner" aria-hidden="true" />
      <span class="ui-sr-only">{props.label ?? "Loading"}</span>
    </span>
  );
}

export function initials(email: string): string {
  const name = email.split("@")[0] ?? email;
  const parts = name.split(/[._-]+/).filter(Boolean);
  return (parts.length > 1 ? `${parts[0]![0]}${parts[1]![0]}` : name.slice(0, 2)).toUpperCase();
}

export function Avatar(props: { readonly email: string; readonly size?: "sm" | "md" }) {
  return (
    <span class={`ui-avatar ui-avatar-${props.size ?? "md"}`} aria-hidden="true">
      {initials(props.email)}
    </span>
  );
}

/** "3m ago"-style relative time, with the absolute date available on hover. */
export function relativeTime(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "—";
  const t = Date.parse(iso.includes("T") || iso.endsWith("Z") ? iso : `${iso.replace(" ", "T")}Z`);
  if (Number.isNaN(t)) return iso;
  const s = Math.round((now - t) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(t).toLocaleDateString();
}

export function Time(props: { readonly iso: string | null | undefined }) {
  return (
    <time datetime={props.iso ?? undefined} title={props.iso ? new Date(props.iso).toLocaleString() : undefined}>
      {relativeTime(props.iso)}
    </time>
  );
}
