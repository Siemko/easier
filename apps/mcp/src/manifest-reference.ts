/**
 * The easier.toml reference `get_manifest_reference` returns (issue #75: agents had no way to learn the `[[crons]]`
 * format). The same text is docs/manifest.md's reference section; a test keeps the two the same.
 */
export const MANIFEST_REFERENCE = `\`easier.toml\` is optional. Put it at the root of the deployed folder only for what detection can't guess: scheduled
jobs, webhooks that skip sign-in, a static site's build, or more memory. Every key is optional; keys Easier doesn't
know are ignored, and the deploy response's \`manifest_warnings\` names them.

\`\`\`toml
# A static site's package.json build script runs on Easier before publishing (uploads: only when true;
# a linked GitHub repository: unless false).
build = true

[static]
output = "dist"                  # the folder the build publishes; default: the first of dist, build, out,
                                 # .output/public, public that has an index.html

[resources]
memory = "1gb"                   # server apps: "512mb" (default), "1gb" or "2gb"

# Scheduled jobs: one [[crons]] table (double brackets) per job.
[[crons]]
name = "daily-digest"            # unique in the app
schedule = "0 7 * * *"           # 5-field cron (07:00 every day), or "cron(0 9 ? * MON *)", "rate(1 hour)", "@daily"
timezone = "Europe/Warsaw"       # optional IANA time zone; default UTC
path = "/cron/daily-digest"      # Easier POSTs to this path of the app when the job runs

# Paths open to callers that don't sign in (everything else stays behind sign-in).
[[webhooks]]
path = "/hooks/github"
methods = ["POST"]               # any of "GET", "POST", "PUT", "PATCH", "DELETE"
# Optional: Easier checks the signature before the app sees the request, and refuses it otherwise.
verify = { type = "hmac-sha256", header = "X-Hub-Signature-256", secret_env = "GITHUB_WEBHOOK_SECRET", prefix = "sha256=" }
# or: verify = { type = "slack-signing", secret_env = "SLACK_SIGNING_SECRET" }

# Optional. Easier refuses writes and WebSocket upgrades that carry a viewer's session but come from another site.
[security]
allow_cross_site_requests = false # the default; true only if other apps' pages call this app with the viewer's session
\`\`\`

**Crons.** A job's request is a POST with the header \`X-Easier-Actor-Type: cron\`; answer below 400 for success. A
sleeping database app is woken first. The app's page (Jobs tab) and \`get_app_status\` (\`crons\`) show each job's runs,
and "Run now" runs one at once. Where crons aren't scheduled yet (\`cron_scheduling: "disabled"\`), they run only with
Run now. Plans limit how many crons are scheduled and how often (\`get_usage\`).

**Webhooks.** \`secret_env\` names an app secret: a person sets its value on the app's page or with
\`easier env set\`; agents can't. Until it is set, Easier refuses requests to that path. \`hmac-sha256\` signs the body
only, with no time in it, so a captured request can be sent again and still pass: handle each delivery once (keep the
sender's delivery id, e.g. GitHub's \`X-GitHub-Delivery\`). \`slack-signing\` also refuses requests over 5 minutes old.

**Paths are matched exactly.** A webhook's or cron's \`path\` starts with \`/\` and uses only ASCII letters, digits and
\`- . _ ~ /\`: no spaces, accents or \`%\` escapes, no \`//\`, no \`.\` or \`..\` segment, no trailing \`/\` (except \`/\` itself). A
deploy with any other path is refused, because no request could ever match it. A request's path is compared after
decoding and case-folding, and must then use the path exactly as written: \`/Hooks/Github\`, \`/hooks/github/\`,
\`//hooks/github\` and encoded spellings (\`/hooks/%67ithub\`) get 400, never reach the app, and aren't checked as if they
were the real route. Configure the path the sender really calls. A path that *continues* a gated one, so that a
framework may read it as the same route (\`/hooks/github;v=1\`, \`/hooks/github.json\`, \`/hooks/github/anything\`), gets 400
too: keep other routes of the app out from under a webhook's or cron's path. A webhook path called with a method it
doesn't list gets 405 (with \`Allow\`), signed or not. Requests with \`..\` segments, an encoded backslash (\`%5C\`) or NUL get
400 for every path of every app; an app that declares webhooks or crons also refuses an encoded slash (\`%2F\`, also
doubly encoded), which an app without them can use freely (\`/files/a%2Fb\`, \`/wiki/AC%2FDC\`).

**Who is calling.** Every request the app receives carries \`X-Easier-Actor-Type\`: \`user\` (a signed-in person),
\`anonymous\` (a visitor of a public app), \`webhook\` or \`cron\` (a request that passed its gate). Easier sets it; a value
sent by the client is dropped, so handlers can rely on it: a route that must only run for a signed webhook or cron
checks for \`webhook\` or \`cron\`.

**Cross-site requests.** Apps share one domain, so to a browser another app's page is "same site". A request with any
method but GET, HEAD or OPTIONS (compared case-insensitively), or a WebSocket upgrade, that carries the viewer's Easier
session and is sent from another site gets 403, with a message that names this setting: \`Sec-Fetch-Site\` is \`same-site\`
or \`cross-site\`, or it is missing and \`Origin\` isn't the app's own. Webhooks and crons don't use the session and are
exempt. Set \`allow_cross_site_requests = true\` only for an app that other apps' pages are meant to call with the
viewer's session.

**Not here.** Runtime and database are detected from the files (a server file, a \`requirements.txt\`, SQLite use).
Config the app reads goes in \`.env.schema\`, not in this file: declare a key \`# @sensitive=false\` on the line above
\`KEY=\` for plain config an agent may set (\`set_app_config\`); any other key is a secret a person sets.`;
