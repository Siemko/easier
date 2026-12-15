# Design-partner form

The landing page's Company card has a **Become a design partner** button. It opens a short form (name, work email,
company, team size, "What would your teams build?") that the control plane emails to the team through SES. Nothing
is stored: the email is the only copy.

## Turning it on: the recipient

The recipient is configuration, never code: the repository is public. It comes from the control plane's
`EASIER_CONTACT_EMAIL` (comma-separated for several addresses), set by the control-plane stack's **`ContactEmail`**
parameter. It's empty by default, and then the form is off. The endpoint answers `503 contact_unavailable`, and the
dialog tells the visitor the form isn't available, and that nothing was sent, with a link to the BYOC setup guide.
Values that aren't email addresses are ignored, so a typo also turns the form off. Check the next section.

To set it, use a change set that keeps every other parameter, with the control-plane template of the live deploy (it
must already have `ContactEmail`), as for `OperatorEmails` in [Activation funnel](funnel.md#operators). It's a
parameter-only change: the tasks restart with the new value.

```bash
AWS_PROFILE=private AWS_REGION=eu-west-1 bun scripts/deploy/cfn-update.ts --stack easier-hosted-dev-cp \
  --role-arn arn:aws:iam::378529104742:role/easier-hosted-dev-cfn \
  --template-url https://easier-cfn-artifacts-378529104742-euw1.s3.eu-west-1.amazonaws.com/templates/ci/<live commit sha>/easier-control-plane.yaml \
  --set ContactEmail=<the team's address>
```

CI deploys keep the parameter's previous value. To turn the form off, set `ContactEmail=` (empty).

**SES:** the email is sent from `EASIER_FROM_EMAIL`, the magic links' sender. If the SES account is
still in the sandbox, the recipient must be a verified identity. The visitor's address only goes in `Reply-To` and
needs no verification. Pressing Reply answers the visitor.

## Checking it works

Send the form once from the landing page. One email should arrive with the subject `Design partner: <company>`. If
it doesn't, check the control plane's log for:

| Log line | Meaning |
| --- | --- |
| `[contact] sending a design-partner request failed: <error>` | SES refused the email or didn't answer, e.g. an unverified recipient in the sandbox, or throttling. `<error>` is only the error's name, the provider's code and the HTTP status (e.g. `EmailRejectedError provider=ses code=MessageRejected status=400`), never its message, which can echo addresses and the subject. The visitor saw "We couldn't send your message. Try again in a minute." |
| `[contact] no email provider configured; a design-partner request was not sent` | Local development without SES or Resend. Production never gets here: without a provider the send fails instead. |
| `[contact] design-partner global rate limit reached; refused` | The overall limit (below) refused a submission. One line per refusal, so the count shows how many were turned away. |
| `[contact] design-partner honeypot hit; dropped` | A bot filled in the hidden field. One line per hit. |

No line includes what the visitor wrote, their address or their company. The answers for a 503 (form off) and for
the per-address 429 aren't logged.

## The endpoint

`POST /v1/contact/design-partner` (public, JSON). It accepts the same browser origins as
`/v1/auth/magic-link/request`, the web app and our own pages, and answers them with CORS headers. Other sites'
pages get `403 forbidden_origin`, while callers that send no `Origin` (scripts) are allowed.

| Field | Rule |
| --- | --- |
| `name` | required, up to 100 characters |
| `email` | required, up to 254 characters; becomes the email's `Reply-To`. A dot-atom local part and a domain of letters, digits and hyphens (`packages/schema/src/email.ts`, shared with the web form): no quotes, angle brackets, commas, semicolons or spaces, so it can't add a display name or a second address to the header. |
| `company` | required, up to 120 characters; it goes in the subject |
| `team_size` | one of `1-10`, `11-50`, `51-200`, `201-1000`, `1000+` |
| `message` | required, up to 2,000 characters |
| `hp_contact_url` | the honeypot: hidden in the form, under a name browsers' autofill doesn't recognise. When it's filled in, the answer is `200 {"ok":true}` and nothing is sent or counted. |

Control characters are stripped (newlines only in `message`). Every field is HTML-escaped in the email. A wrong field
gets `400 invalid_field` with `field` and a message for people. A failed send gets `502 send_failed`, and the visitor can
retry. Each submission is sent once, with no SDK retries, so a timeout can't deliver it twice.

### Rate limits

Valid submissions are limited to **5 per address per hour** (IPv4 address or IPv6 /64, from the ALB's
`X-Forwarded-For` entry, as for abuse reports) and **30 per hour overall**. Over a limit, the endpoint answers
`429 rate_limited` with `Retry-After`, `retry_after_s` and `scope`: `address` (this visitor sent too many) or
`global` (the overall ceiling; the dialog says "We're getting a lot of requests right now — try again in N minutes").
Invalid submissions and honeypot hits don't count. Bodies over the JSON limit (1 MiB) get `413` before they're parsed.

The counts live **in memory, per control-plane task**. With N tasks the overall ceiling is N × 30, and a restart
resets them. That's enough for a form whose worst case is mail to the team. If it's ever abused at scale, move the
counts to the database, as abuse reports do (`store.abuse.checkReportRateLimit`). The limits are
`DESIGN_PARTNER_RATE_LIMITS` in `apps/control-plane/src/contact.ts`.
