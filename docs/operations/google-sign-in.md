# Google sign-in

Builders (the dashboard) and app viewers (an app's sign-in page) can sign in with Google as well as with an emailed
magic link. It is an OpenID Connect authorization code flow with PKCE, `state` and `nonce`, run by
[`openid-client`](https://github.com/panva/openid-client), a certified OpenID relying party. A Google sign-in ends in
the same browser session as a magic link, so tokens, lifetimes, sign out everywhere and app sessions at the IAPs work
the same way ([Sign-in, tokens and sign-out](sign-in-and-tokens.md)). Google sign-in is off until its OAuth client is
configured, and the magic link always stays available.

## Setting it up

1. **Google Cloud console → Google Auth Platform** (a project of its own for Easier):
   - **Branding**: app name `Easier`, support email, logo (optional), home page `https://easier.sh`, privacy policy
     and terms URLs, and `easier.sh` as an **authorized domain**.
   - **Audience**: user type **External**, then **Publish app** (in "Testing" only listed test users can sign in). The
     scopes are `openid`, `email` and `profile`, which aren't sensitive: no Google verification review is needed,
     though branding verification is needed for the logo to show.
   - **Data access**: add `openid`, `.../auth/userinfo.email` and `.../auth/userinfo.profile`, nothing else.
   - **Clients → Create client**: type **Web application**, name `easier-control-plane-<env>`.
     - **Authorized JavaScript origins**: none needed (the flow is server-side).
     - **Authorized redirect URIs**: `https://api.easier.sh/auth/google/callback` (the stack's `ApiHostname`). For
       local development, a separate client with `http://localhost:4000/auth/google/callback`.
2. **The secret** (Secrets Manager, in the control plane's account and region), one JSON value: the client's JSON file
   as Google's console downloads it (`{"web":{…}}`, stored as is), or just the two values:

   ```bash
   aws secretsmanager create-secret --name easier/hosted-dev/google-oauth \
     --secret-string '{"client_id":"….apps.googleusercontent.com","client_secret":"GOCSPX-…"}'
   ```

3. **The stack**: set the control-plane stack's `GoogleOAuthSecretArn` to the secret's full ARN (with its 6-character
   suffix), once a control plane with this template is deployed. This adds the secret to the execution role's policy,
   an IAM change that `scripts/deploy/cfn-update.ts` refuses (for CI and admins alike), so an admin makes the change
   set by hand with the admin service role ([Which service role](deploys-and-alerts.md)), keeping every other
   parameter:

   ```bash
   export AWS_PROFILE=private AWS_REGION=eu-west-1
   export ARN=arn:aws:secretsmanager:eu-west-1:378529104742:secret:easier/hosted-dev/google-oauth-AbCdEf
   aws cloudformation describe-stacks --stack-name easier-hosted-dev-cp \
     --query 'Stacks[0].Parameters[].ParameterKey' --output json \
     | python3 -c 'import json,os,sys; print(json.dumps([{"ParameterKey": k, "ParameterValue": os.environ["ARN"]}
         if k == "GoogleOAuthSecretArn" else {"ParameterKey": k, "UsePreviousValue": True} for k in json.load(sys.stdin)]))' \
     > /tmp/cp-params.json
   aws cloudformation create-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-google-oauth \
     --use-previous-template --capabilities CAPABILITY_NAMED_IAM --parameters file:///tmp/cp-params.json \
     --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn-admin
   aws cloudformation wait change-set-create-complete --stack-name easier-hosted-dev-cp --change-set-name admin-google-oauth
   aws cloudformation describe-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-google-oauth \
     --query 'Changes[].ResourceChange.[Action,LogicalResourceId,Replacement]' --output table
   # Expect exactly: CpExecutionRole (Modify), CpTaskDefinition (Modify, replaced: a new revision), CpService (Modify).
   aws cloudformation execute-change-set --stack-name easier-hosted-dev-cp --change-set-name admin-google-oauth
   aws cloudformation wait stack-update-complete --stack-name easier-hosted-dev-cp
   ```

   ECS injects the whole secret as `EASIER_GOOGLE_OAUTH`. The control plane logs `Google sign-in is on` at startup,
   and refuses to start if the value is malformed. `GET /v1/auth/providers` answers `{"google":true,…}`, and the
   dashboard and app sign-in pages show **Continue with Google**.

**Local development:** `EASIER_GOOGLE_OAUTH='{"client_id":"…","client_secret":"…"}' bun run --cwd apps/control-plane dev`
with the localhost client.

**Rotating the client secret:** add a new secret to the client in Google's console, put it in the Secrets Manager
value, force a new control-plane deployment (ECS reads secrets when a task starts), then delete the old secret in
Google's console. **Turning it off:** clear `GoogleOAuthSecretArn` (the same hand-made change set, with `ARN=`). Linked accounts stay linked, and
everyone can still sign in with a magic link.

## How it works

- **Start** (`POST /auth/google/start`, a form on our pages only: its `Origin` must be the API's or an allowed one).
  It creates a sign-in flow (state, nonce, PKCE verifier, where to continue) kept server-side in `oauth_flows` for 10
  minutes. The browser gets only `__Host-easier_oauth_<first 16 characters of the state>`, an `HttpOnly`,
  `SameSite=Lax` cookie with the flow's handle (only its hash is stored), and a redirect to Google with
  `prompt=select_account`. There is one cookie per sign-in, so sign-ins started in two tabs don't overwrite each other.
- **Callback** (`GET /auth/google/callback`). The flow is taken (single use, an atomic delete on handle and state) only
  with this browser's flow cookie for the callback's `state`. A callback another site crafted, or one replayed, signs
  no one in (login CSRF), and it can't cancel a sign-in in progress either. `openid-client` then redeems the code with the PKCE verifier and validates the ID token (issuer,
  audience, expiry, nonce). The redirect URI is built from `PUBLIC_CP_ORIGIN`, never from the request's `Host`.
- **Which account.** A Google account is identified by its immutable `sub`. Once linked (`user_identities`), it signs
  in as its user even if its email later changes. A Google account not yet linked is linked to the user with its email
  (created if new), **only when Google is authoritative for that email**: `email_verified` and either a `@gmail.com`
  address or a Google Workspace account (`hd` set). Anyone can register a personal Google account with
  `alice@acme.com` without being in Acme's Workspace; Google checked the mailbox once but doesn't vouch for it, so such
  an account is refused with a pointer to the magic link. `hd` is the Workspace's primary domain, so it isn't compared
  with the address's domain (secondary domains). Linking is recorded in the audit log (`user.identity_linked`).
  Suspended accounts are refused before anything is linked. As with magic links, whoever controls a domain's mail
  controls its addresses: if a company's domain lapses and someone else sets up Workspace on it, they can sign in as
  its old addresses. Suspend or delete those users when a customer's domain goes away.
- **Org.** `org_domain` stays the email's domain, as for magic links, so "Anyone at acme.com" means the same thing
  whichever way someone signed in, and the IAPs need nothing new. The Workspace domain Google vouched for (`hd`) is kept
  on the identity. `/v1/me` returns it as `google_workspace_domain`, and the share dialog marks "Anyone at acme.com" as
  **Google Workspace** when it is the owner's verified domain.
- **Apps.** The app sign-in page (`/auth/authorize`) puts Google first. Its form posts to `/auth/google/start` with the
  app, `return_to` and the IAP's sign-in state, and the callback continues to the app's IAP like a magic link does. The
  page's CSP `form-action` allows `https://accounts.google.com`, because browsers apply it to the redirect that answers
  the form post too.

## App sign-in state (IAP)

An app's `/__easier/callback` only redeems a code when the browser was sent to sign in by that app's IAP. Before
redirecting a signed-out visitor to `/auth/authorize`, the IAP puts a random state in the host-only cookie
`__Host-easier_state` (10 minutes, `HttpOnly`, `SameSite=Lax`) and in the URL. The control plane carries it through
every sign-in path (an existing session, a magic link, Google, development sign-in) and echoes it on the callback,
where the IAP compares it to the cookie. Without this, someone with access to an app could send a colleague a callback
link carrying a code of their own, and the colleague would use the app as them.

- One cookie per browser and app, reused by every sign-in while it lives. Tabs signing in at once share it, and an
  app that keeps calling its API while signed out can't pile up cookies. Reuse doesn't renew it: a state is valid at
  most 10 minutes from when it was minted, since it appears in URLs (and load balancer logs).
- A callback that doesn't match never redeems its code. It starts the sign-in over once, with a new state starting
  with `r`. A restart that doesn't match either (the browser keeps no cookies, or a crafted link) ends on an error page
  asking to allow cookies, with no loop.
- **Magic links in another browser.** A magic link opened in a browser other than the one that requested it (another
  device, or a link someone forwarded) still signs that browser in, then restarts the app's sign-in there. Because a
  forwarded link would sign its reader in as the person who requested it, the browser that requests a link from our
  own pages gets a `__Host-easier_signin` cookie (10 minutes; only its hash is stored with the link; requests from
  other sites are refused, and callers without an `Origin`, like scripts, get none), and the confirmation page of a
  link opened without it says, before anything happens, that the link was requested from another browser or device,
  who it signs in as, and to close the page if someone sent it. That warning is the only defence left: someone who
  ignores it can still be signed in as the link's requester.

**Release order:** deploy the **control plane before the IAPs**. A control plane from before this release doesn't
echo the state, and a new IAP would show every viewer the error page. New control planes work with old IAPs, which
send no state. The Deploy workflow's `both` updates the IAP first, so run `cp`, then `iap`. Rolling the control plane
back to before this release once the IAPs run it has the same effect: roll the IAPs back first.
