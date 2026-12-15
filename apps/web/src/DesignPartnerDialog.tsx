import * as Dialog from "@kobalte/core/dialog";
import { createSignal, For, Match, Show, Switch } from "solid-js";
import {
  EMPTY_FORM,
  FIELD_LIMITS,
  SETUP_GUIDE_URL,
  submitDesignPartner,
  TEAM_SIZES,
  validateDesignPartner,
  type DesignPartnerForm,
  type FormField,
  type SubmitResult,
} from "./design-partner.ts";

type Phase = "editing" | "sending" | "sent" | "unavailable";

/**
 * The Company card's "Become a design partner" button and its dialog: a short form emailed to the team
 * (`POST /v1/contact/design-partner`). Kobalte's dialog, as in the dashboard: focus is trapped inside, Escape and a
 * click outside close it, and focus goes back to the button. Styled like the landing page's sign-in dialog.
 */
export function DesignPartnerDialog(props: { readonly submit?: (form: DesignPartnerForm) => Promise<SubmitResult> }) {
  const [open, setOpen] = createSignal(false);
  const [form, setForm] = createSignal<DesignPartnerForm>(EMPTY_FORM);
  const [phase, setPhase] = createSignal<Phase>("editing");
  const [error, setError] = createSignal<{ readonly message: string; readonly field?: FormField } | null>(null);
  const fields: Partial<Record<FormField, HTMLElement>> = {};
  let outcome: HTMLDivElement | undefined;

  const set = (key: keyof DesignPartnerForm) => (e: { currentTarget: { value: string } }) => {
    setForm({ ...form(), [key]: e.currentTarget.value });
  };

  const onOpenChange = (next: boolean) => {
    if (!next && phase() === "sending") return; // let the request finish; the button says it's sending
    setOpen(next);
    // A sent form starts over next time; a half-filled one is kept.
    if (!next && phase() === "sent") {
      setForm(EMPTY_FORM);
      setPhase("editing");
    }
    if (!next) setError(null);
  };

  const showError = (message: string, field?: FormField) => {
    setError(field ? { message, field } : { message });
    if (field) queueMicrotask(() => fields[field]?.focus());
  };

  const onSubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (phase() === "sending") return;
    const problem = validateDesignPartner(form());
    if (problem) return showError(problem.message, problem.field);
    setError(null);
    setPhase("sending");
    const result = await (props.submit ?? submitDesignPartner)(form());
    if (result.kind === "error") {
      setPhase("editing");
      showError(result.message, result.field);
      return;
    }
    setPhase(result.kind);
    // The form is gone: move focus to what replaced it, so it's announced and Tab starts from there.
    queueMicrotask(() => outcome?.focus());
  };

  /** Props tying a control to its label, the error message when it's the field at fault, and its ref. */
  const control = (field: FormField) => ({
    id: `dp-${field}`,
    ref: (el: HTMLElement) => (fields[field] = el),
    "aria-invalid": error()?.field === field ? ("true" as const) : undefined,
    "aria-describedby": error()?.field === field ? "dp-error" : undefined,
  });

  return (
    <Dialog.Root open={open()} onOpenChange={onOpenChange}>
      <Dialog.Trigger class="lp-btn-outline lp-btn-outline-pink lp-btn-block">Become a design partner</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay class="lp-overlay" />
        <div class="lp-dialog-positioner">
          <Dialog.Content class="lp-modal lp-modal-scroll">
            <div class="lp-modal-top">
              <span class="lp-logo">
                <span class="lp-dot" /> easier.sh
              </span>
              {/* Plain buttons: Kobalte's CloseButton names itself "Dismiss", whatever it shows. */}
              <button type="button" class="lp-copy-btn" onClick={() => onOpenChange(false)}>
                Close
              </button>
            </div>
            <Dialog.Title class="lp-modal-title">Become a design partner</Dialog.Title>
            <Dialog.Description class="lp-modal-sub">
              Run Easier in your company's AWS account and shape what comes next with us. Tell us about your team.
            </Dialog.Description>

            <Switch>
              <Match when={phase() === "sent"}>
                <div ref={outcome} tabIndex={-1} class="lp-dp-outcome">
                  <div class="banner banner-ok">Thanks — we'll reply within two business days.</div>
                  <button type="button" class="lp-btn-primary lp-btn-block" onClick={() => onOpenChange(false)}>
                    Done
                  </button>
                </div>
              </Match>
              <Match when={phase() === "unavailable"}>
                <div ref={outcome} tabIndex={-1} class="lp-dp-outcome">
                  <div class="banner banner-err">
                    The design-partner form isn't available right now. Your message wasn't sent. Meanwhile, the{" "}
                    <a href={SETUP_GUIDE_URL} target="_blank" rel="noreferrer" class="lp-dev-link">
                      setup guide
                    </a>{" "}
                    shows how to run Easier in your AWS account.
                  </div>
                </div>
              </Match>
              <Match when={true}>
                <form class="lp-dp-form" novalidate onSubmit={(e) => void onSubmit(e)}>
                  <Show when={error()}>
                    {(err) => (
                      <div id="dp-error" class="banner banner-err" role="alert">
                        {err().message}
                      </div>
                    )}
                  </Show>
                  <label class="lp-label" for="dp-name">
                    Name
                  </label>
                  <input
                    {...control("name")}
                    class="lp-input"
                    type="text"
                    autocomplete="name"
                    maxlength={FIELD_LIMITS.name}
                    value={form().name}
                    onInput={set("name")}
                  />
                  <label class="lp-label" for="dp-email">
                    Work email
                  </label>
                  <input
                    {...control("email")}
                    class="lp-input"
                    type="email"
                    autocomplete="email"
                    maxlength={FIELD_LIMITS.email}
                    placeholder="you@company.com"
                    value={form().email}
                    onInput={set("email")}
                  />
                  <label class="lp-label" for="dp-company">
                    Company
                  </label>
                  <input
                    {...control("company")}
                    class="lp-input"
                    type="text"
                    autocomplete="organization"
                    maxlength={FIELD_LIMITS.company}
                    value={form().company}
                    onInput={set("company")}
                  />
                  <label class="lp-label" for="dp-teamSize">
                    Team size
                  </label>
                  <select {...control("teamSize")} class="lp-input lp-select" value={form().teamSize} onChange={set("teamSize")}>
                    <option value="" disabled>
                      Choose one
                    </option>
                    <For each={TEAM_SIZES}>{(size) => <option value={size.value}>{size.label}</option>}</For>
                  </select>
                  <label class="lp-label" for="dp-message">
                    What would your teams build?
                  </label>
                  <textarea
                    {...control("message")}
                    class="lp-input lp-textarea"
                    rows={4}
                    maxlength={FIELD_LIMITS.message}
                    value={form().message}
                    onInput={set("message")}
                  />
                  {/* The honeypot: hidden from people and assistive tech, left empty by everyone but bots. */}
                  <div class="lp-hp" aria-hidden="true">
                    <label for="dp-website">Website</label>
                    <input
                      id="dp-website"
                      name="website"
                      type="text"
                      tabIndex={-1}
                      autocomplete="off"
                      value={form().website}
                      onInput={set("website")}
                    />
                  </div>
                  <button type="submit" class="lp-btn-primary lp-btn-block lp-dp-submit" disabled={phase() === "sending"}>
                    {phase() === "sending" ? "Sending…" : "Send"}
                  </button>
                </form>
              </Match>
            </Switch>
          </Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
