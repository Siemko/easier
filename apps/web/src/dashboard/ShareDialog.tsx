import type { Visibility } from "@easier/schema";
import { RadioGroup } from "@kobalte/core/radio-group";
import Building2 from "lucide-solid/icons/building";
import CircleCheck from "lucide-solid/icons/circle-check";
import Eye from "lucide-solid/icons/eye";
import Globe from "lucide-solid/icons/globe";
import Lock from "lucide-solid/icons/lock";
import UserPlus from "lucide-solid/icons/user-plus";
import X from "lucide-solid/icons/x";
import { A } from "@solidjs/router";
import { createComputed, createMemo, createSignal, For, type JSX, on, Show } from "solid-js";
import { formatAppUrl, type AppSummary } from "../apps.ts";
import { useUi } from "./Dashboard.tsx";
import { canManage, viewerPreview } from "./model.ts";
import { useStore } from "./store.ts";
import { Avatar, Badge, Button, Callout, CopyButton, Field, IconButton, Modal, SelectField } from "./ui.tsx";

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
  const ui = useUi();
  const [email, setEmail] = createSignal("");
  const [role, setRole] = createSignal<"user" | "editor">("user");
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  // General access is staged: moving through the radios (arrow keys select as they go) changes nothing until Save.
  const [access, setAccess] = createSignal<Visibility>(props.app.visibility);
  const [savingAccess, setSavingAccess] = createSignal(false);
  const [reviewNote, setReviewNote] = createSignal("");
  const [requestingReview, setRequestingReview] = createSignal(false);
  const accessChanged = () => access() !== props.app.visibility;
  /** The app's org is the Google Workspace domain Google vouched for at the owner's sign-in (shown as verified). */
  const orgIsVerifiedWorkspace = () =>
    props.app.owner_email === store.user().email &&
    store.googleWorkspaceDomain() !== "" &&
    store.googleWorkspaceDomain() === props.app.org_domain;
  const needsReviewForChoice = () => {
    const ps = store.publicSharing();
    if (!ps || ps.allowed || props.app.owner_email !== store.user().email) return false;
    if (access() === "public" && props.app.visibility !== "public") return true;
    if (access() === "org" && props.app.visibility === "restricted" && ps.consumer_org_domain) return true;
    return false;
  };
  const requestReview = async () => {
    setRequestingReview(true);
    await store.requestPublicSharingReview(reviewNote());
    setRequestingReview(false);
  };
  let accessGroup: HTMLDivElement | undefined;
  let emailInput: HTMLInputElement | undefined;
  /** Nobody else can open the app yet (it's restricted, and only its owner is on it). */
  const unshared = () => props.app.visibility === "restricted" && props.app.grants.length <= 1;
  /** "Who should open this?": the first step for an app nobody else can open yet, until a choice is made. */
  const [guide, setGuide] = createSignal(false);
  /** Who can open the app now, after a change made in this dialog: shown with the link to send them. */
  const [success, setSuccess] = createSignal<{ readonly who: string; readonly how: string } | null>(null);
  /**
   * The sharing in effect, and the app's state (paused or not): the success message is about them, so it goes away when
   * they change (access saved again, a person removed, the app paused or resumed, a change made elsewhere) and is set
   * again only by a change that widens it. It never outlives what it claims.
   */
  /** Paused (by its owner, the Easier team or its budget): the IAP turns everyone away, whatever the sharing says. */
  const paused = () => props.app.state === "quarantined" || props.app.state === "budget_paused";
  // Keyed on paused or not, not the full state: an app waking up or going to sleep doesn't change who can open it.
  const savedSharing = createMemo(
    () =>
      `${paused()}|${props.app.visibility}|${props.app.grants.map((g) => `${g.principal_type}:${g.principal_id}:${g.role}`).join(",")}`,
  );
  /**
   * The success message for access just granted to `who` ("Anyone with the link", "bob@acme.com"). A paused app opens
   * for nobody, so then it says the access is saved and starts once the app is resumed, not "can open it now".
   */
  const granted = (who: string, how: string) =>
    paused()
      ? { who: `${who} can open it once the app is resumed`, how: `The access is saved. The app is paused, so nobody can open it until it's resumed. ${how}` }
      : { who: `${who} can open it now`, how };
  createComputed(on(savedSharing, () => setSuccess(null), { defer: true }));
  // A change staged but not saved: the message would describe what's about to change.
  createComputed(on(access, () => accessChanged() && setSuccess(null), { defer: true }));
  const [checkEmail, setCheckEmail] = createSignal("");
  const check = () => viewerPreview(props.app, checkEmail());
  /**
   * A consumer email domain (gmail.com…) as the app's org: "everyone at" it is anyone with such an address, nearly as
   * wide as public, so the guide doesn't offer it as a plain choice (the radio cards keep it, with the review note).
   */
  const orgIsConsumer = () => !!store.publicSharing()?.consumer_org_domain;
  // Reset on opening, and when the dialog moves to another app (a preview's note opens its parent's sharing). Only an
  // opening starts with the guide: moving to the parent is already a choice ("Share parent-app").
  createComputed(
    on([() => props.open, () => props.app.id], ([open], prev) => {
      if (!open) return;
      setAccess(props.app.visibility);
      setSuccess(null);
      setCheckEmail("");
      setGuide(!prev?.[0] && !isPreview() && canManage(props.app) && unshared());
    }),
  );
  const choosePeople = () => {
    setGuide(false);
    queueMicrotask(() => emailInput?.focus());
  };
  const chooseAccess = (v: Visibility) => {
    setGuide(false);
    setAccess(v);
    // The choice is staged like any other (it applies on Save): land on it, with Save right after.
    queueMicrotask(() => accessGroup?.querySelector<HTMLInputElement>("input:checked")?.focus());
  };
  /** A PR's preview follows its parent's sharing: shown read-only, pointing at the parent when you can see it. */
  const isPreview = () => !!props.app.is_preview || !!props.app.preview_of;
  const previewOf = () => props.app.preview_of ?? null;
  /** The parent, when this user can change its sharing (the list loaded it, and they manage it). */
  const parentApp = () => {
    const parent = previewOf();
    const app = parent ? store.appById(parent.id) : null;
    return app && canManage(app) ? app : null;
  };
  const currentAccess = () => ACCESS_OPTIONS.find((o) => o.value === props.app.visibility) ?? ACCESS_OPTIONS[0]!;
  const shareParent = () => {
    const parent = parentApp();
    if (!parent) return;
    ui.openShare(parent);
    // The button goes away with the note: focus the parent's email field instead of dropping it to <body>.
    queueMicrotask(() => emailInput?.focus());
  };

  const saveAccess = async () => {
    setSavingAccess(true);
    const target = access();
    const ok = await store.setVisibility(props.app, target);
    setSavingAccess(false);
    if (ok && props.app.visibility === target && target !== "restricted") {
      setSuccess(
        target === "public"
          ? granted("Anyone with the link", "Nobody has to sign in. Send the link to whoever should see it.")
          : granted(
              `Everyone at ${props.app.org_domain}`,
              `They sign in with their ${props.app.org_domain} email, then the app opens. Send them the link.`,
            ),
      );
    }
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
    const outcome = await store.grant(props.app, value, role());
    if (outcome) setEmail("");
    if (outcome === "applied") {
      setSuccess(granted(value, `They sign in with ${value}, then the app opens. Send them the link.`));
    }
    setBusy(false);
  };

  return (
    <Modal
      returnFocusTo={props.returnFocusTo}
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={<>Share “{props.app.slug}”</>}
      description={
        isPreview()
          ? "A preview of a pull request. It's shared with the same people as the app it previews."
          : "Everyone you add signs in with their work email before the app opens."
      }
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
      <Show when={isPreview() && !previewOf()}>
        <Callout tone="info" title="This is a pull request's preview">
          <p>
            It follows the sharing of the app it previews, and every deploy copies it again, so people and access can't
            be changed here. Ask that app's owner to share it instead.
          </p>
        </Callout>
      </Show>
      <Show when={previewOf()}>
        {(parent) => (
          <Callout
            tone="info"
            title={<>This is a preview of {parent().slug}</>}
            actions={
              <Show
                when={parentApp()}
                fallback={
                  <A
                    class="ui-btn ui-btn-secondary ui-btn-sm"
                    href={`/apps/${parent().id}`}
                    onClick={() => props.onOpenChange(false)}
                  >
                    Open {parent().slug}
                  </A>
                }
              >
                <Button size="sm" onClick={shareParent}>
                  Share {parent().slug}
                </Button>
              </Show>
            }
          >
            <p>
              It follows {parent().slug}'s sharing, and every deploy copies it again, so people and access can't be
              changed here. Share {parent().slug} instead: the preview follows.
            </p>
          </Callout>
        )}
      </Show>
      <Show when={guide()}>
        <section class="share-guide" aria-labelledby="share-guide-title">
          <h3 class="ui-section-label" id="share-guide-title">
            Who should open this?
          </h3>
          <p class="ui-help">Right now only you can. Pick who else should; you can change it any time.</p>
          <ul class="share-guide-options">
            <li>
              <button type="button" class="share-guide-option" onClick={choosePeople}>
                <UserPlus size={18} aria-hidden="true" />
                <span>
                  <strong>Specific people</strong>
                  <span class="ui-help">Add them by email. They sign in before it opens.</span>
                </span>
              </button>
            </li>
            <Show when={!orgIsConsumer()}>
              <li>
                <button type="button" class="share-guide-option" onClick={() => chooseAccess("org")}>
                  <Building2 size={18} aria-hidden="true" />
                  <span>
                    <strong>Everyone at {props.app.org_domain}</strong>
                    <span class="ui-help">Anyone who signs in with a {props.app.org_domain} email.</span>
                  </span>
                </button>
              </li>
            </Show>
            <li>
              <button type="button" class="share-guide-option" onClick={() => chooseAccess("public")}>
                <Globe size={18} aria-hidden="true" />
                <span>
                  <strong>Anyone with the link</strong>
                  <span class="ui-help">No sign-in. Only for things that are fine to be public.</span>
                </span>
              </button>
            </li>
          </ul>
          <Button variant="ghost" size="sm" class="share-guide-skip" onClick={() => setGuide(false)}>
            Show all sharing settings
          </Button>
        </section>
      </Show>

      {/* Always present, so the message is announced when it appears (a live region added with its text often isn't). */}
      <div role="status">
        <Show when={success()}>
          {(s) => (
            <div class="share-success">
              <CircleCheck size={20} aria-hidden="true" class="share-success-icon" />
              <div class="share-success-text">
                <p class="share-success-title">{s().who}</p>
                <p class="ui-help">{s().how}</p>
              </div>
              <CopyButton text={formatAppUrl(props.app)} what="link" label="Copy the link" variant="primary" />
            </div>
          )}
        </Show>
      </div>

      <Show when={!isPreview() && !guide()}>
        <form class="share-invite" onSubmit={invite} novalidate>
          <Field
            ref={(el) => (emailInput = el)}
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
      </Show>

      <Show when={!guide()}>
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
                <Show when={g.role !== "owner" && !isPreview()} fallback={<span class="share-person-spacer" />}>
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

        <Show
          when={!isPreview()}
          fallback={
            <>
              <h3 class="ui-section-label">General access</h3>
              <p class="ui-help">
                {currentAccess().label(props.app.org_domain)}: {currentAccess().hint}
              </p>
            </>
          }
        >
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
                      <RadioGroup.ItemLabel class="ui-radio-label">
                        {o.label(props.app.org_domain)}
                        <Show when={o.value === "org" && orgIsVerifiedWorkspace()}>
                          {" "}
                          <Badge tone="ok" title="Google confirmed this is your organization's Google Workspace domain">
                            Google Workspace
                          </Badge>
                        </Show>
                      </RadioGroup.ItemLabel>
                      <RadioGroup.ItemDescription class="ui-radio-desc">{o.hint}</RadioGroup.ItemDescription>
                    </span>
                  </RadioGroup.Item>
                )}
              </For>
            </div>
          </RadioGroup>
          <Show when={(props.app.content_flagged_at ?? 0) > 0}>
            <Callout tone="err" title="Flagged by automated safety scan">
              <p>
                This app's latest release was flagged ({props.app.content_flag_summary || "suspicious credential form"})
                and can't be shared publicly. Remove the flagged content and redeploy, or contact the Easier team.
              </p>
            </Callout>
          </Show>
          <Show when={needsReviewForChoice()}>
            <Callout
              tone="info"
              title={
                store.publicSharing()?.requested_at
                  ? "Public sharing review pending"
                  : "Quick review needed for public sharing"
              }
            >
              <Show
                when={!store.publicSharing()?.requested_at}
                fallback={
                  <p>
                    Your request is in the operator queue. You can share with specific people by email in the meantime.
                  </p>
                }
              >
                <p>
                  {access() === "org"
                    ? `Sharing with everyone at ${props.app.org_domain} opens the app to anyone with a ${props.app.org_domain} address. `
                    : ""}
                  New accounts on the Free plan need a quick operator review before sharing this widely. Share with
                  specific people by email in the meantime, or request a review below.
                </p>
                <div class="ui-row ui-row-bottom" style={{ "margin-top": "0.5rem" }}>
                  <Field
                    label="What are you sharing? (optional)"
                    placeholder="Short note for the reviewer"
                    value={reviewNote()}
                    onChange={setReviewNote}
                  />
                  <Button size="sm" variant="primary" disabled={requestingReview()} onClick={() => void requestReview()}>
                    {requestingReview() ? "Sending…" : "Request review"}
                  </Button>
                </div>
              </Show>
            </Callout>
          </Show>
          <Show when={accessChanged()}>
            <div class="ui-row share-access-save">
              <p class="ui-help">Not saved yet: who can open the app changes when you save.</p>
              <Button size="sm" variant="primary" disabled={savingAccess()} onClick={() => void saveAccess()}>
                {savingAccess() ? "Saving…" : "Save general access"}
              </Button>
            </div>
          </Show>
        </Show>

        {/*
          "See it as Sarah", without becoming Sarah: what the IAP would do for that email, worked out from the sharing
          shown above. Opening the app as someone else would mean minting their session, which nobody should be able to.
        */}
        <details class="share-check">
          <summary>
            <Eye size={15} aria-hidden="true" /> See it as someone else
          </summary>
          <div class="share-check-body">
            <Field
              label="Their email"
              placeholder="sarah@company.com"
              type="email"
              value={checkEmail()}
              onChange={setCheckEmail}
              description={accessChanged() ? "Uses the saved settings: save general access to include your change." : undefined}
            />
            <div class="share-check-result" aria-live="polite">
              <Show when={check()}>
                {(c) => (
                  <div class={`share-check-outcome share-check-${c().outcome}`}>
                    <p class="share-check-title">{c().title}</p>
                    <p class="ui-help">{c().detail}</p>
                  </div>
                )}
              </Show>
            </div>
          </div>
        </details>
      </Show>
    </Modal>
  );
}
