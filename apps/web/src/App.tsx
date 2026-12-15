import { createSignal, lazy, Match, Suspense, Switch } from "solid-js";
import { ApiError, apiRequest, configureApi, describeError } from "./api.ts";
import { CONTROL_PLANE_URL, type UserSummary } from "./apps.ts";
import {
  forgetLegacyToken,
  sessionEndedNotice,
  shouldForgetLegacyToken,
  takeLegacyTokens,
} from "./auth.ts";
import { isDashboardPath, signedOutReturnPath } from "./dashboard/model.ts";
import { LandingPage } from "./LandingPage.tsx";

// Loaded only once someone is signed in, so the landing page stays light.
const Dashboard = lazy(() => import("./dashboard/Dashboard.tsx").then((m) => ({ default: m.Dashboard })));

const RETURN_TO_KEY = "easier_return_to";

function rememberReturnTo(path: string): void {
  try {
    window.sessionStorage.setItem(RETURN_TO_KEY, path);
  } catch {
    // Storage unavailable (privacy modes): signing in lands on the apps list instead.
  }
}

/** A dashboard link opened while signed out: after signing in (which returns to `/`), continue there. */
function takeReturnTo(): string | null {
  try {
    const path = window.sessionStorage.getItem(RETURN_TO_KEY);
    window.sessionStorage.removeItem(RETURN_TO_KEY);
    return path && isDashboardPath(path.split("?")[0]!) ? path : null;
  } catch {
    return null;
  }
}

export function App() {
  // Never keep a token in the URL or in storage: the session is the API's HttpOnly cookie.
  const legacyTokens = takeLegacyTokens(window.location.href, window.localStorage, (url) =>
    window.history.replaceState(window.history.state, "", url),
  );

  const [user, setUser] = createSignal<UserSummary | null>(null);
  /** Whether the first session check finished (dashboard URLs wait for it instead of flashing the landing page). */
  const [checked, setChecked] = createSignal(false);
  const [loginEmail, setLoginEmail] = createSignal(import.meta.env.DEV ? "alice@acme.com" : "");
  /** Whether the API offers Google sign-in (asked once; off until it answers). */
  const [googleSignIn, setGoogleSignIn] = createSignal(false);
  void apiRequest<{ google?: boolean }>("/v1/auth/providers")
    .then((p) => setGoogleSignIn(p.google === true))
    .catch(() => {});
  const [magicLinkPreview, setMagicLinkPreview] = createSignal("");
  const [statusMsg, setStatusMsg] = createSignal("");
  const [errorMsg, setErrorMsg] = createSignal("");

  const enterDashboard = (u: UserSummary) => {
    if (window.location.pathname === "/" && !window.location.search) {
      const back = takeReturnTo();
      if (back) window.history.replaceState(null, "", back);
    }
    setUser(u);
  };

  const signedOut = (notice = "") => {
    setUser(null);
    setStatusMsg("");
    setErrorMsg(notice);
    if (window.location.pathname !== "/") window.history.replaceState(null, "", "/");
  };

  configureApi({
    onUnauthorized: (err) => {
      // The session ended under a signed-in user (expired, or revoked elsewhere): say so on the sign-in page.
      if (!user()) return;
      signedOut(sessionEndedNotice(err.code));
    },
  });

  // Restores the session from the cookie, after trading any legacy token for a cookie session (which revokes it).
  void (async () => {
    for (const legacy of legacyTokens) {
      const status = await apiRequest("/v1/auth/session", {
        method: "POST",
        headers: { Authorization: `Bearer ${legacy.token}` },
      })
        .then(() => 200)
        .catch((err: unknown) => (err instanceof ApiError ? err.status : null));
      // The stored copy goes once the exchange settled; kept (and retried next time) on network errors and 5xx.
      if (legacy.source === "storage" && shouldForgetLegacyToken(status)) forgetLegacyToken(window.localStorage);
    }
    try {
      enterDashboard((await apiRequest<{ user: UserSummary }>("/v1/me")).user);
    } catch {
      // Not signed in (401) or the Control Plane is unreachable: show the landing page.
      const back = signedOutReturnPath(window.location.pathname, window.location.search);
      if (back) {
        rememberReturnTo(back);
        window.history.replaceState(null, "", "/");
      }
    } finally {
      setChecked(true);
    }
  })();

  const requestMagicLink = async (email: string) => {
    setErrorMsg("");
    setMagicLinkPreview("");
    try {
      const data = await apiRequest<{ message?: string; dev_preview_url?: string }>("/v1/auth/magic-link/request", {
        method: "POST",
        body: JSON.stringify({ email }),
      });
      setStatusMsg(data.message ?? `Magic link sent to ${email}`);
      if (data.dev_preview_url) setMagicLinkPreview(data.dev_preview_url);
    } catch (err) {
      setStatusMsg("");
      setErrorMsg(describeError(err));
    }
  };

  /** Dev only: sign in as a seeded user without a magic link. */
  const devSignIn = async (email: string) => {
    try {
      const data = await apiRequest<{ user: UserSummary }>("/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({ email }),
      });
      // Remount the dashboard for the new user.
      setUser(null);
      setUser(data.user);
    } catch (err) {
      setErrorMsg(`Sign-in failed: ${describeError(err)}`);
    }
  };

  return (
    <Switch
      fallback={
        <LandingPage
          loginEmail={loginEmail()}
          onEmailInput={setLoginEmail}
          onRequestMagicLink={requestMagicLink}
          statusMsg={statusMsg()}
          errorMsg={errorMsg()}
          magicLinkPreview={magicLinkPreview()}
          googleSignInUrl={googleSignIn() ? `${CONTROL_PLANE_URL}/auth/google/start` : ""}
        />
      }
    >
      <Match when={user()} keyed>
        {(u) => (
          <Suspense fallback={<div class="dash-boot" role="status" aria-label="Loading your dashboard" />}>
            <Dashboard
              user={u}
              onSignedOut={() => signedOut()}
              onSwitchUser={import.meta.env.DEV ? (email) => void devSignIn(email) : undefined}
            />
          </Suspense>
        )}
      </Match>
      <Match when={!checked() && isDashboardPath(window.location.pathname)}>
        <div class="dash-boot" role="status" aria-label="Loading your dashboard" />
      </Match>
    </Switch>
  );
}
