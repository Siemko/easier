import type { Visibility } from "@easier/schema";
import { A, useSearchParams } from "@solidjs/router";
import Bot from "lucide-solid/icons/bot";
import CheckCheck from "lucide-solid/icons/check-check";
import UserRound from "lucide-solid/icons/user-round";
import { createSignal, For, onMount, Show } from "solid-js";
import type { ApprovalSummary } from "../apps.ts";
import { useStore } from "./store.ts";
import { Button, EmptyState, PageHeader, SelectField, Spinner } from "./ui.tsx";

const CURRENT_ACCESS: Record<Visibility, string> = {
  restricted: "only invited people",
  org: "everyone in your organization",
  public: "anyone with the link",
};

export function ApprovalsPage() {
  const store = useStore();
  const [search] = useSearchParams<{ approve?: string }>();

  return (
    <div class="ui-page">
      <PageHeader
        title="Approvals"
        description="Agents can deploy on their own, but widening who can open an app waits for you. Access requests from teammates land here too."
      />
      <Show when={store.loaded()} fallback={<Spinner label="Loading approvals" />}>
        <Show
          when={store.approvals().length > 0}
          fallback={
            <EmptyState icon={<CheckCheck size={28} />} title="You're all caught up">
              <p>No requests are waiting for you.</p>
            </EmptyState>
          }
        >
          <ul class="approvals" aria-label="Pending requests">
            <For each={store.approvals()}>
              {(apr) => <ApprovalItem apr={apr} highlighted={search.approve === apr.id} />}
            </For>
          </ul>
        </Show>
      </Show>
    </div>
  );
}

function ApprovalItem(props: { readonly apr: ApprovalSummary; readonly highlighted: boolean }) {
  const store = useStore();
  const [role, setRole] = createSignal<"user" | "editor">("user");
  const [busy, setBusy] = createSignal(false);
  let el: HTMLLIElement | undefined;
  const isWiden = () => props.apr.action_kind === "share_widen";
  const target = () => props.apr.payload?.target_visibility ?? "org";

  // A link from an approval email points here: bring that request into view.
  onMount(() => {
    if (props.highlighted) requestAnimationFrame(() => el?.scrollIntoView({ block: "center" }));
  });

  /** What Approve and Deny act on, for their accessible names. */
  const subject = () =>
    isWiden()
      ? `opening ${props.apr.app_slug} to ${target() === "public" ? "anyone with the link" : "everyone in your organization"}`
      : `${props.apr.requested_by_email} for ${props.apr.app_slug}`;

  const decide = async (decision: "approved" | "denied") => {
    // Where focus goes once this request leaves the list: the next one, else the previous one, else the heading.
    const neighbour = (el?.nextElementSibling ?? el?.previousElementSibling) as HTMLElement | null;
    setBusy(true);
    await store.decide(props.apr, decision, role());
    setBusy(false);
    // Gone once decided, or after a refusal that expired it (its app deleted, or a preview's change filed before #24).
    if (!el?.isConnected) {
      (neighbour?.isConnected ? neighbour : document.querySelector<HTMLElement>("#main [data-page-title]"))?.focus();
    }
  };

  return (
    <li
      ref={el}
      class={`approval ${props.highlighted ? "highlighted" : ""}`}
      aria-current={props.highlighted ? "true" : undefined}
      tabindex="-1"
    >
      <span class="approval-icon" aria-hidden="true">
        {isWiden() ? <Bot size={18} /> : <UserRound size={18} />}
      </span>
      <div class="approval-text">
        <Show
          when={isWiden()}
          fallback={
            <p>
              <strong>{props.apr.requested_by_email}</strong> asks for access to{" "}
              <A href={`/apps/${props.apr.app_id}`} class="ui-inline-link">{props.apr.app_slug}</A>
            </p>
          }
        >
          <p>
            An <strong>agent</strong> working for {props.apr.requested_by_email} wants to open{" "}
            <A href={`/apps/${props.apr.app_id}`} class="ui-inline-link">{props.apr.app_slug}</A> to{" "}
            <strong>{target() === "public" ? "anyone with the link" : "everyone in your organization"}</strong>
            {props.apr.payload?.current_visibility ? ` (today: ${CURRENT_ACCESS[props.apr.payload.current_visibility]})` : ""}.
          </p>
        </Show>
      </div>
      <div class="approval-actions">
        <Show when={!isWiden()}>
          <SelectField
            label={`Role for ${props.apr.requested_by_email}`}
            hideLabel
            value={role()}
            onChange={setRole}
            options={[
              { value: "user", label: "As user" },
              { value: "editor", label: "As editor" },
            ]}
          />
        </Show>
        <Button variant="ghost" disabled={busy()} onClick={() => void decide("denied")} aria-label={`Deny ${subject()}`}>
          Deny
        </Button>
        <Button
          variant="primary"
          disabled={busy()}
          onClick={() => void decide("approved")}
          aria-label={`Approve ${subject()}`}
        >
          Approve
        </Button>
      </div>
    </li>
  );
}
