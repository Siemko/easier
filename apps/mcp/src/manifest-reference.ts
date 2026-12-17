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
\`\`\`

**Crons.** A job's request is a POST with the header \`X-Easier-Actor-Type: cron\`; answer below 400 for success. A
sleeping database app is woken first. The app's page (Jobs tab) and \`get_app_status\` (\`crons\`) show each job's runs,
and "Run now" runs one at once. Where crons aren't scheduled yet (\`cron_scheduling: "disabled"\`), they run only with
Run now. Plans limit how many crons are scheduled and how often (\`get_usage\`).

**Webhooks.** \`secret_env\` names an app secret: a person sets its value on the app's page or with
\`easier env set\`; agents can't. Until it is set, Easier refuses requests to that path. \`hmac-sha256\` signs the body
only, with no time in it, so a captured request can be sent again and still pass: handle each delivery once (keep the
sender's delivery id, e.g. GitHub's \`X-GitHub-Delivery\`). \`slack-signing\` also refuses requests over 5 minutes old.

**Not here.** Runtime and database are detected from the files (a server file, a \`requirements.txt\`, SQLite use).
Config the app reads goes in \`.env.schema\`, not in this file: declare a key \`# @sensitive=false\` on the line above
\`KEY=\` for plain config an agent may set (\`set_app_config\`); any other key is a secret a person sets.`;
