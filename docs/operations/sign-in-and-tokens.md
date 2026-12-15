# Sign-in, tokens and sign-out

- **Dashboard.** The magic link opens a confirmation page on the API (`/auth/magic`; the GET never consumes the
  link, so mail scanners can't burn it); its POST consumes the single-use, 10-minute link and sets the session as an
  `HttpOnly` cookie on the API origin, then redirects to the dashboard with **no token in the URL**. The dashboard
  (`www.easier.sh`) and the API (`api.easier.sh`) are the same site, so its credentialed requests carry the cookie;
  it never sees a token. Keep them same-site (`VITE_API_URL`) or the dashboard can't sign in. Cookie-authenticated
  API mutations must come from an allowed `Origin`, and so must the auth pages' own form posts (magic-link confirm,
  `/auth/authorize`, request access, sign out: their `Origin` must be the API's own or an allowed one), which blocks
  login CSRF and forced sign-outs. `GET /auth/logout` only shows a confirmation; its form's POST signs out.
- **Google.** "Continue with Google" (dashboard and app sign-in pages, once configured) ends in the same browser
  session as a magic link; see [Google sign-in](google-sign-in.md) for the flow, which Google accounts may sign in as
  whom, and its setup.
- **App sign-in state.** An app's `/__easier/callback` redeems its code only in the browser that app's IAP sent to sign
  in (the `__Host-easier_state` cookie against the callback's `state`); a mismatch starts the sign-in over once
  ([details](google-sign-in.md#app-sign-in-state-iap)).
- **Tokens at rest.** Only the SHA-256 of every token (browser session, CLI, agent, service) and of every magic link
  and IAP auth code is stored, plus a 12-character display prefix (`eas_1a2b3c4d`) that identifies a token
  (`GET /v1/auth/tokens`, humans only; `DELETE /v1/auth/tokens/<prefix>`; `easier tokens list` / `easier tokens
  revoke <prefix>`; the dashboard's **Tokens**). Tokens are shown once, at creation, and never logged.
- **Lifetimes.** Browser sessions: 30 days, renewed on use. CLI tokens: 90 days, renewed on use. Agent tokens: an
  expiry chosen at creation (`POST /v1/auth/agent-tokens {"expires_in_days": N}`, default 90, at most 365; the
  dashboard has a 7d/30d/90d/1y picker), not renewed. An expired token gets `401 {"error":"token_expired"}` with a
  message saying which kind expired (the dashboard shows "Your session expired — sign in again"); expired rows are
  deleted 30 days later (hourly cleanup, with spent magic links and auth codes). The smoke service account's token has
  no expiry: it is rotated by bumping its `generation` (see [Production smoke test](smoke-test.md)), lives
  only in Secrets Manager, and a TTL would just make the smoke test fail silently when nobody rotates it. The same goes
  for the [agent evaluation](agent-eval.md)'s account, whose service token is the only agent credential that may delete
  (its own) apps. Its token is also a GitHub environment secret, and the agents under test can read it at runtime:
  if it ever leaks, bump its `generation` (agent-eval.md, "What the agent can see").
- **Sign out.** `POST /v1/auth/logout` (dashboard **Sign out**, `easier logout`) revokes the token used.
  **Sign out everywhere** (`POST /v1/auth/logout-all`, `easier logout --all`) bumps the user's `session_ver`: every
  browser session and CLI token is revoked, IAP auth codes not yet redeemed become void, and the IAPs drop the
  user's app sessions (the `user.revoked` event, in the same transaction, and the snapshot on reconnect). Agent tokens
  are separate credentials of unattended agents (MCP, CI) and keep working; **Revoke everything (incl. agent tokens)**
  (`{"agent_tokens": true}`, `easier logout --all --agent-tokens`) revokes them too, and **Revoke agent tokens only**
  (`POST /v1/auth/agent-tokens/revoke-all`) just them. Only humans can do any of this. Minting from an authenticated
  request (CLI and agent tokens, the legacy exchange) re-checks its credential under the user-row lock that sign out
  everywhere takes, so a request authenticated just before it can't mint anything valid after it. Incidents:
  `scripts/ops/revoke-tokens.ts` ([Revoking credentials in an incident](incident-credentials.md)).
- **Upgrading.** On startup the control plane hashes existing plaintext tokens and auth codes in place, in one
  transaction (Postgres: under a table lock, with set-based statements so the lock is brief; SQLite: waits and
  retries, bounded, while another process holds the file). Nobody is signed out: existing human tokens become CLI
  tokens (90 days, renewed on use) and agent tokens get the 1-year maximum, both counted from the migration; the smoke
  token keeps working. A dashboard still holding a token from the old `?token=` redirect strips it from the URL at
  once and trades it for a cookie session (`POST /v1/auth/session`, single use: the exposed token is consumed); the
  `localStorage` copy is removed once that exchange succeeded (or was refused). This release is **roll-forward
  only**: see [Roll-forward-only releases](releases.md).
- **Session cookie name.** In production the session cookie is `__Host-easier_cp_sess` (`Secure`, `Path=/`, no
  `Domain`, `HttpOnly`, `SameSite=Lax`); development over plain http keeps `easier_cp_sess`, since the prefix
  requires `Secure`. Why: any page on a `*.easier.sh` host can set a cookie with `Domain=easier.sh` that browsers then
  send to `api.easier.sh`, and apps were served at `*.apps.easier.sh` until they moved to their own registrable domain,
  `easierapps.online` ([App domain](app-domain.md)); since the move an app can no longer set cookies for `easier.sh`,
  nor is it same-site with the API, but the prefix stays. Under a plain name, such a tossed cookie would sign a visitor
  into the attacker's account (login CSRF / session fixation: they would then deploy or set secrets there). Browsers accept a `__Host-` cookie only from the
  API host itself, so no app can set or overwrite it. The control plane reads only `__Host-easier_cp_sess` in
  production (never the old name, which anyone can toss), treats several different values under that name as no
  session, and answers any request carrying the old `easier_cp_sess` with a `Set-Cookie` that deletes it from the API
  host (a copy tossed for `easier.sh` is out of its reach, but is never read). The only other cookies it sets live 10
  minutes: `__Host-easier_oauth_<…>`, one per sign-in at Google in progress, and `__Host-easier_signin`, which marks
  the browser that requested a magic link ([Google sign-in](google-sign-in.md)).
  Otherwise the auth pages carry their state (magic-link token, app, `return_to`, the IAP's sign-in state) in the form
  or URL, not in cookies.
- **`SameSite=Lax`, not Strict.** Apps are on another site (`easierapps.online`): a signed-out visitor is sent from
  the app to `api.easier.sh/auth/authorize` by a top-level navigation, and browsers omit a Strict cookie on it, so
  every app would ask a signed-in user to sign in again. Lax sends the cookie on cross-site top-level GETs only, and
  that GET changes nothing but issuing a single-use code redirected to the app's stored hostname
  (`/__easier/callback?code=…&return_to=…`; the IAP accepts only a relative `return_to`): another site can at most
  sign a visitor into an app as themselves. Cross-site subrequests and POSTs still carry no cookie, and every
  cookie-authenticated mutation, auth forms included, still needs an allowed `Origin`. Nobody is signed out by the
  change: a cookie set as Strict becomes Lax when its session is next renewed (or at the next sign-in).
- **Release note (`__Host-` session cookie).** Existing dashboard sessions are not carried over: everyone signed in to
  the dashboard signs in again once (magic link). CLI, agent and service tokens (bearer) and app sessions at the IAPs
  are unaffected. Rolling back to an older control plane signs dashboard users out once more (it only reads
  `easier_cp_sess`).
- **Apps and other apps (Public Suffix List, issue #6).** Apps are not same-site with `easier.sh`, but they share the
  registrable domain `easierapps.online` with each other until it is on the Public Suffix List: one app's page can set
  a cookie with `Domain=easierapps.online` that browsers send to every other app, and apps count as same-site for each
  other (`SameSite` doesn't separate them). The IAP's session cookie is `__Host-easier_sess` (host-only, `Secure`,
  `Path=/`), the only name it reads, so no other app can set or overwrite it; apps that set cookies of their own
  should use `__Host-` names too. Once `easierapps.online` is on the list, every app hostname is a site of its own.
- **The IAP's cookies stay out of apps.** The IAP removes its own cookies (`__Host-easier_sess`, the app session, and
  `__Host-easier_state`, the sign-in state, and their development names) from every request before it reaches the
  app, whatever the runtime. From the app's responses (WebSocket upgrades included) it drops any `Set-Cookie` that
  would set or delete them, nameless ones too (`=easier_sess=…`, which browsers send back under that name), and the
  `"cookies"` directive of `Clear-Site-Data` (a `"*"` keeps everything else). The app gets the viewer's identity only
  from the `X-Easier-*` headers and the signed assertion, never a credential it could log, leak or replay, and its
  responses can't set, replace or clear the IAP's cookies. (It can still send a viewer to `/__easier/logout`, which
  signs them out of that app only, and its JavaScript can set cookies of its own.) Those names (with or without
  `__Host-`, in any case) are reserved: an app's own cookies by those names are dropped too.
