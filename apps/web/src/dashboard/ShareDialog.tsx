import type { Visibility } from "@easier/schema";
import { RadioGroup } from "@kobalte/core/radio-group";
import Building2 from "lucide-solid/icons/building";
import Globe from "lucide-solid/icons/globe";
import Lock from "lucide-solid/icons/lock";
import X from "lucide-solid/icons/x";
import { createComputed, createSignal, For, type JSX, on, Show } from "solid-js";
import { formatAppUrl, type AppSummary } from "../apps.ts";
import { useStore } from "./store.ts";
import { Avatar, Badge, Button, CopyButton, Field, IconButton, Modal, SelectField } from "./ui.tsx";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Static on purpose: `<For>` keys rows by identity, so options rebuilt on every data refresh would re-create the
 * radios and drop keyboard focus out of the dialog.
 */
const ACCESS_OPTIONS: readonly {
  readonly value: Visibility;
  readonly label: (orgDomain: string) => string;
  readonly hint: string;
  readonly Icon: (p: { size: number }) => JSX.Element;
}[] = [
  { value: "restricted", label: () => "Restricted", hint: "Only people added above can open it.", Icon: Lock },
  {
    value: "org",
    label: (org) => `Anyone at ${org}`,
    hint: "Colleagues signed in with your company email can use it.",
    Icon: Building2,
  },
  { value: "public", label: () => "Anyone with the link", hint: "No sign-in required. Use with care.", Icon: Globe },
];

export function ShareDialog(props: {
  readonly app: AppSummary;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly returnFocusTo?: () => HTMLElement | null | undefined;
}) {
  const store = useStore();
  const [email, setEmail] = createSignal("");
  const [role, setRole] = createSignal<"user" | "editor">("user");
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  // General access is staged: moving through the radios (arrow keys select as they go) changes nothing until Save.
  const [access, setAccess] = createSignal<Visibility>(props.app.visibility);
  const [savingAccess, setSavingAccess] = createSignal(false);
  const accessChanged = () => access() !== props.app.visibility;
  let accessGroup: HTMLDivElement | undefined;
  createComputed(on(() => props.open, (open) => open && setAccess(props.app.visibility)));

  const saveAccess = async () => {
    setSavingAccess(true);
    await store.setVisibility(props.app, access());
    setSavingAccess(false);
    // Applied, or waiting for approval: either way the radios show what is in effect now.
    setAccess(props.app.visibility);
    // The Save button goes away: keep focus on the choice instead of dropping it to <body>.
    accessGroup?.querySelector<HTMLInputElement>("input:checked")?.focus();
  };

  const invite = async (e: SubmitEvent) => {
    e.preventDefault();
    const value = email().trim();
    if (!EMAIL_RE.test(value)) {
      setError("Enter an email address, like bob@acme.com.");
      return;
    }
    setError("");
    setBusy(true);
    if (await store.grant(props.app, value, role())) setEmail("");
    setBusy(false);
  };

  return (
    <Modal
      returnFocusTo={props.returnFocusTo}
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={<>Share “{props.app.slug}”</>}
      description="Everyone you add signs in with their work email before the app opens."
      footer={
        <>
          <CopyButton text={formatAppUrl(props.app)} what="link" label="Copy link" />
          <span class="ui-spacer" />
          <Button variant="primary" onClick={() => props.onOpenChange(false)}>
            Done
          </Button>
        </>
      }
    >
      <form class="share-invite" onSubmit={invite} novalidate>
        <Field
          class="share-email"
          label="Add people by email"
          placeholder="name@company.com"
          type="email"
          autocomplete="email"
          value={email()}
          onChange={(v) => {
            setEmail(v);
            if (error()) setError("");
          }}
          error={error()}
        />
        <SelectField
          label="Role"
          value={role()}
          onChange={setRole}
          options={[
            { value: "user", label: "User" },
            { value: "editor", label: "Editor" },
          ]}
        />
        <Button type="submit" variant="primary" class="share-invite-btn" disabled={busy()}>
          {busy() ? "Inviting…" : "Invite"}
        </Button>
      </form>
      <p class="ui-help share-roles">
        <strong>Users</strong> can open the app. <strong>Editors</strong> can also deploy, configure and share it.
      </p>

      <h3 class="ui-section-label" id="share-people">
        People with access
      </h3>
      <ul class="share-people" aria-labelledby="share-people">
        <For each={props.app.grants}>
          {(g) => (
            <li class="share-person">
              <Avatar email={g.principal_id} size="sm" />
              <span class="share-person-email">
                {g.principal_id}
                <Show when={g.principal_id === store.user().email}>
                  <span class="ui-muted"> (you)</span>
                </Show>
              </span>
              <Badge tone={g.role === "owner" ? "pink" : "muted"}>{g.role[0]!.toUpperCase() + g.role.slice(1)}</Badge>
              <Show when={g.role !== "owner"} fallback={<span class="share-person-spacer" />}>
                <IconButton
                  label={`Remove ${g.principal_id}`}
                  onClick={() => void store.revokeGrant(props.app, g.principal_id)}
                >
                  <X size={16} aria-hidden="true" />
                </IconButton>
              </Show>
            </li>
          )}
        </For>
      </ul>

      <RadioGroup ref={accessGroup} class="share-access" value={access()} onChange={(v) => setAccess(v as Visibility)}>
        <RadioGroup.Label class="ui-section-label">General access</RadioGroup.Label>
        <div class="share-access-options">
          <For each={ACCESS_OPTIONS}>
            {(o) => (
              <RadioGroup.Item value={o.value} class="ui-radio-card">
                <RadioGroup.ItemInput class="ui-radio-input" />
                <RadioGroup.ItemControl class="ui-radio-control">
                  <RadioGroup.ItemIndicator class="ui-radio-indicator" />
                </RadioGroup.ItemControl>
                <span class="ui-radio-icon" aria-hidden="true">
                  <o.Icon size={16} />
                </span>
                <span class="ui-radio-text">
                  <RadioGroup.ItemLabel class="ui-radio-label">{o.label(props.app.org_domain)}</RadioGroup.ItemLabel>
                  <RadioGroup.ItemDescription class="ui-radio-desc">{o.hint}</RadioGroup.ItemDescription>
                </span>
              </RadioGroup.Item>
            )}
          </For>
        </div>
      </RadioGroup>
      <Show when={accessChanged()}>
        <div class="ui-row share-access-save">
          <p class="ui-help">Not saved yet: who can open the app changes when you save.</p>
          <Button size="sm" variant="primary" disabled={savingAccess()} onClick={() => void saveAccess()}>
            {savingAccess() ? "Saving…" : "Save general access"}
          </Button>
        </div>
      </Show>
    </Modal>
  );
}
