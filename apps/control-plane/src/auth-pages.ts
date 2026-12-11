function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderLoginPage(params: {
  readonly appSlug: string;
  readonly appId: string;
  readonly returnTo: string;
  readonly error?: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in to ${escapeHtml(params.appSlug)} · Easier</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { background: #181b24; border: 1px solid #2b3040; border-radius: 14px; padding: 2rem; width: min(400px, 90vw); box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 0.5rem; font-size: 1.35rem; }
    p { color: #9ca3af; font-size: 0.92rem; line-height: 1.45; margin-top: 0; }
    label { display: block; font-size: 0.85rem; margin-bottom: 0.4rem; color: #d1d5db; }
    input { width: 100%; box-sizing: border-box; padding: 0.65rem 0.75rem; border-radius: 8px; border: 1px solid #374151; background: #0f1117; color: #fff; font-size: 0.95rem; margin-bottom: 1rem; }
    button { width: 100%; padding: 0.7rem; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; font-size: 0.95rem; cursor: pointer; }
    button:hover { background: #2563eb; }
    .quick { margin-top: 1rem; display: flex; gap: 0.5rem; }
    .quick button { background: #262b38; font-weight: 500; font-size: 0.82rem; padding: 0.5rem; }
    .quick button:hover { background: #32394a; }
    .err { color: #fca5a5; font-size: 0.85rem; margin-bottom: 0.75rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Sign in to <code>${escapeHtml(params.appSlug)}</code></h1>
    <p>Protected by Easier Identity-Aware Proxy (local dev SSO).</p>
    ${params.error ? `<div class="err">${escapeHtml(params.error)}</div>` : ""}
    <form method="POST" action="/auth/authorize">
      <input type="hidden" name="app" value="${escapeHtml(params.appId)}" />
      <input type="hidden" name="return_to" value="${escapeHtml(params.returnTo)}" />
      <label for="email">Work or personal email</label>
      <input id="email" name="email" type="email" required placeholder="alice@acme.com" autofocus />
      <button type="submit">Continue with SSO</button>
    </form>
    <div class="quick">
      <form method="POST" action="/auth/authorize" style="flex:1">
        <input type="hidden" name="app" value="${escapeHtml(params.appId)}" />
        <input type="hidden" name="return_to" value="${escapeHtml(params.returnTo)}" />
        <input type="hidden" name="email" value="alice@acme.com" />
        <button type="submit">alice@acme.com</button>
      </form>
      <form method="POST" action="/auth/authorize" style="flex:1">
        <input type="hidden" name="app" value="${escapeHtml(params.appId)}" />
        <input type="hidden" name="return_to" value="${escapeHtml(params.returnTo)}" />
        <input type="hidden" name="email" value="bob@acme.com" />
        <button type="submit">bob@acme.com</button>
      </form>
    </div>
  </div>
</body>
</html>`;
}

export function renderRequestAccessPage(params: {
  readonly appSlug: string;
  readonly appId: string;
  readonly ownerEmail: string;
  readonly userEmail: string;
  readonly requested?: boolean;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>You need access · ${escapeHtml(params.appSlug)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { background: #181b24; border: 1px solid #2b3040; border-radius: 14px; padding: 2rem; width: min(420px, 90vw); box-shadow: 0 20px 50px rgba(0,0,0,0.4); }
    h1 { margin: 0 0 0.5rem; font-size: 1.35rem; }
    p { color: #9ca3af; font-size: 0.93rem; line-height: 1.5; }
    button { padding: 0.7rem 1.2rem; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; font-size: 0.95rem; cursor: pointer; }
    button:hover { background: #2563eb; }
    .ok { background: #064e3b; border: 1px solid #10b981; color: #d1fae5; padding: 0.8rem; border-radius: 8px; font-size: 0.9rem; }
    .meta { margin-top: 1.25rem; font-size: 0.82rem; color: #6b7280; }
    a { color: #93c5fd; }
    button.link { background: none; padding: 0; color: #93c5fd; font-weight: 400; font-size: inherit; text-decoration: underline; }
  </style>
</head>
<body>
  <div class="card">
    <h1>You need access</h1>
    <p><strong>${escapeHtml(params.appSlug)}</strong> is private. Signed in as <code>${escapeHtml(params.userEmail)}</code>.</p>
    ${
      params.requested
        ? `<div class="ok">Access request sent to <strong>${escapeHtml(params.ownerEmail)}</strong>. Refresh this page once approved.</div>`
        : `<form method="POST" action="/auth/request-access">
             <input type="hidden" name="app" value="${escapeHtml(params.appId)}" />
             <button type="submit">Request access</button>
           </form>`
    }
    <div class="meta">
      Owner: ${escapeHtml(params.ownerEmail)} ·
      <form method="POST" action="/auth/logout" style="display:inline">
        <input type="hidden" name="app" value="${escapeHtml(params.appId)}" />
        <button type="submit" class="link">Switch account</button>
      </form>
    </div>
  </div>
</body>
</html>`;
}

export function renderMagicConfirmPage(params: {
  readonly email: string;
  readonly token: string;
  readonly appSlug?: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Confirm sign-in · Easier</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #090b10; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { background: #111520; border: 1px solid #232b3e; border-radius: 14px; padding: 2rem; width: min(410px, 90vw); box-shadow: 0 20px 50px rgba(0,0,0,0.45); text-align: center; }
    h1 { margin: 0 0 0.5rem; font-size: 1.35rem; }
    p { color: #94a3b8; font-size: 0.92rem; line-height: 1.5; }
    button { width: 100%; padding: 0.75rem; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; font-size: 0.96rem; cursor: pointer; margin-top: 0.75rem; }
    button:hover { background: #2563eb; }
    .note { margin-top: 1rem; font-size: 0.78rem; color: #64748b; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Confirm sign-in</h1>
    <p>Continue as <strong>${escapeHtml(params.email)}</strong>${params.appSlug ? ` to open <code>${escapeHtml(params.appSlug)}</code>` : " into Easier"}.</p>
    <form method="POST" action="/auth/magic/verify">
      <input type="hidden" name="token" value="${escapeHtml(params.token)}" />
      <button type="submit">Complete Sign-In</button>
    </form>
    <div class="note">Single-use magic link · Protected against automated email link scanners.</div>
  </div>
</body>
</html>`;
}

export function renderCheckInboxPage(params: { readonly email: string; readonly appSlug: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Check your inbox · Easier</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #090b10; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { background: #111520; border: 1px solid #232b3e; border-radius: 14px; padding: 2rem; width: min(410px, 90vw); text-align: center; }
    p { color: #94a3b8; font-size: 0.92rem; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Check your inbox</h1>
    <p>We sent a single-use Magic Link to <strong>${escapeHtml(params.email)}</strong> to open <code>${escapeHtml(params.appSlug)}</code>.</p>
  </div>
</body>
</html>`;
}

/** Sign-out confirmation: GET never signs out (links, prefetches); the form's POST does. */
export function renderLogoutPage(params: { readonly appId: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign out · Easier</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #090b10; color: #f3f4f6; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .card { background: #111520; border: 1px solid #232b3e; border-radius: 14px; padding: 2rem; width: min(410px, 90vw); text-align: center; }
    button { width: 100%; padding: 0.75rem; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; font-size: 0.96rem; cursor: pointer; margin-top: 0.75rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Sign out of Easier?</h1>
    <form method="POST" action="/auth/logout">
      <input type="hidden" name="app" value="${escapeHtml(params.appId)}" />
      <button type="submit">Sign out</button>
    </form>
  </div>
</body>
</html>`;
}
