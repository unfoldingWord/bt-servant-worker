# BT Servant service runbook

**Status: DRAFT for issue #469.** Not yet walked through by Jaap-Jan. Section 2 lists
access gaps that must be closed before this runbook works without Ian.

This runbook is for bringing BT Servant back up during an outage without needing Ian. It
lists every service, how they connect, how to check each one, and how to restart it.

Last checked against production: 2026-12-16 (engine v2.62.6).

## 1. Start here: something is down

Work down this list. Stop at the first check that fails and go to that service's section.

1. **Is the engine up?** Open <https://api.btservant.ai/health>. It should return
   `{"status":"healthy","version":"..."}`. Everything else depends on this one service.
2. **Is it one channel or all of them?** Ask where the user saw the problem.
   - All channels fail: the engine or the Anthropic API (sections 4.1 and 5.1).
   - Only WhatsApp, Telegram or Signal: that gateway (section 4.4).
   - Only the web chat: the web client (section 4.2).
3. **Does a chat turn work end to end?** Sign in at <https://app.btservant.ai> and send a
   message. The health check only shows the engine is running. It does not call Anthropic,
   so a healthy engine can still fail every chat.
4. **Read the engine's logs.** Cloudflare dashboard → Workers & Pages → `bt-servant-worker`
   → Logs. Look for errors in the last few minutes. Section 5 lists the known ones.

Run the health checks from a browser or with `curl`. Cloudflare blocks some scripted
clients (error 1010), which looks like an outage but is not one.

| What users report                                             | Look at first                       |
| ------------------------------------------------------------- | ----------------------------------- |
| Every chat fails, on every channel                            | Section 5.1 (spend limit), then 5.2 |
| "Sorry, I encountered an error" for some users only           | Section 5.5                         |
| Chats answer, but with no Bible resources or with tool errors | Section 5.4                         |
| Long answers stop partway                                     | Section 5.6                         |
| "Processing failed" on a broad research question              | Section 5.7                         |
| One channel is silent, the others work                        | Section 4.4                         |
| It broke right after a release                                | Section 5.3                         |

## 2. Signing in

Sign in to each service with your unfoldingWord Google account. No passwords or keys are
needed to follow this runbook, and none are stored in it.

Signing in with Google only proves who you are. Each service separately decides whether
your account is a member. Before an outage, open each of these and confirm you can see
the BT Servant resources:

| Service                  | What you should be able to see                                              |
| ------------------------ | --------------------------------------------------------------------------- |
| Cloudflare dashboard     | The `unfoldingWord` account and the workers named in section 3              |
| GitHub                   | The `unfoldingWord` organization; the Actions tab of each repo in section 3 |
| Anthropic Console        | The organization that holds BT Servant's API key and spend limit            |
| Fly.io                   | The three `bt-servant-*` production apps in section 3                       |
| PostHog                  | The BT Servant project                                                      |
| Meta Business / WhatsApp | The business account for the BT Servant number                              |

Who has access (from Ian, 2026-12-16):

| Service                     | Who can sign in                                         |
| --------------------------- | ------------------------------------------------------- |
| Cloudflare                  | Jaap-Jan and Ian are admins                             |
| Fly.io                      | Jaap-Jan and Ian are admins                             |
| Anthropic Console           | Ian and Jesse are admins. Elsy has billing access only. |
| OpenAI                      | Ian and Jesse (Ian's recollection, not checked)         |
| Meta Business / WhatsApp    | Ian and Jesse                                           |
| Telegram bot, Signal number | Ian only                                                |
| PostHog                     | Ian, Elsy and others                                    |

**Access gaps to close:**

- **Jaap-Jan is not a member of the Anthropic Console.** Until he is added as an admin,
  he cannot fix the spend-limit outage in section 5.1. This is the most urgent gap.
- Jaap-Jan is not a member of the OpenAI or Meta accounts.
- The Telegram bot and the Signal number are held by Ian alone.
- API keys and shared logins are held by Ian alone. There is no shared vault yet. This
  runbook needs none of them, but replacing a lost or leaked key does.

## 3. The services

### On Cloudflare (account `unfoldingWord`)

| Service          | Worker name                       | Production URL                                          | What it does                                                                                                   | Repo                                 |
| ---------------- | --------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Engine           | `bt-servant-worker`               | `api.btservant.ai`                                      | Runs every chat. Calls Claude, the MCP knowledge servers and text-to-speech. Stores conversations.             | `bt-servant-worker`                  |
| Web client       | `bt-servant-web-client`           | `app.btservant.ai`                                      | The web chat.                                                                                                  | `bt-servant-web-client`              |
| Admin portal     | `bt-servant-admin-portal`         | `admin.btservant.ai`                                    | Where admins edit modes, languages, MCP servers and API keys.                                                  | `bt-servant-admin-portal`            |
| Baruch           | `baruch`                          | `baruch.btservant.ai`                                   | The configuration assistant inside the admin portal.                                                           | `baruch`                             |
| WhatsApp gateway | `bt-servant-whatsapp-gateway`     | `bt-servant-whatsapp-gateway.unfoldingword.workers.dev` | Passes WhatsApp messages to the engine and replies back.                                                       | `bt-servant-whatsapp-gateway`        |
| Telegram gateway | `bt-servant-telegram-gateway`     | `bt-servant-telegram-gateway.unfoldingword.workers.dev` | The same, for Telegram.                                                                                        | `bt-servant-telegram-gateway`        |
| Telemetry        | `bt-servant-telemetry-production` | `telemetry.btservant.ai`                                | Usage dashboard. Reads the engine's logs, stores counts in a D1 database, forwards to PostHog, posts to Zulip. | `bt-servant-telemetry`               |
| Tail worker      | `bt-servant-tail`                 | none                                                    | Receives the engine's logs.                                                                                    | `bt-servant-worker` (`tail-worker/`) |

The engine keeps its data in Cloudflare: five KV namespaces (org admin keys, org config, MCP
server list, prompt overrides, partner API keys), two R2 buckets (`bt-servant-audio`,
`bt-servant-ptxprint`) and Durable Objects (one per user, holding the conversation).

Each service also has a staging copy with `-staging` in the name (telemetry's is `-dev`),
on `staging-*.btservant.ai`. The admin portal and Baruch have a `-dev` copy as well.

### On Fly.io

| Service                 | Fly app                          | What it does                                                                                             | Repo                                          |
| ----------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Signal gateway          | `bt-servant-signal-gateway`      | Passes Signal messages to the engine. A long-running service with a disk, because Signal has no webhook. | `bt-servant-signal-gateway`                   |
| OpenTelemetry collector | `bt-servant-otel-collector-prod` | Receives traces and metrics from the engine.                                                             | `bt-servant-worker` (`infra/otel-collector/`) |
| OpenObserve             | `bt-servant-openobserve-prod`    | Stores and shows those traces, logs and metrics.                                                         | `bt-servant-worker` (`infra/openobserve/`)    |

### Outside services the engine depends on

| Service                 | Used for                          | If it fails                                                         |
| ----------------------- | --------------------------------- | ------------------------------------------------------------------- |
| Anthropic API           | Every chat answer                 | All chats fail. See section 5.1.                                    |
| OpenAI API              | Text-to-speech for spoken replies | Spoken replies fail; text chat still works.                         |
| MCP knowledge servers   | Bible translation resources       | Chats answer without resources, or with errors. See the list below. |
| Meta WhatsApp Cloud API | WhatsApp delivery                 | WhatsApp only.                                                      |
| Telegram Bot API        | Telegram delivery                 | Telegram only.                                                      |
| PostHog, Zulip          | Telemetry reporting               | Reporting only. Users are not affected.                             |

OpenRouter is supported by the engine as a fallback but is **not** configured in
production (no `OPENROUTER_API_KEY` secret is set; checked 2026-12-16).

The MCP knowledge servers in production on 2026-12-16. The live list is on the admin
portal's MCP servers page.

| ID                  | Address                                 | Run by                                                                                                          |
| ------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `translation-helps` | `tc-helps.mcp.servant.bible/v2/mcp`     | unfoldingWord Cloudflare account (repo `translation-helps-mcp`), most likely worker `translation-helps-mcp-v2`. |
| `fia`               | `fia-mcp.unfoldingword.workers.dev/mcp` | unfoldingWord Cloudflare account, worker `fia-mcp` (repo `fia-mcp`). Needs a token, which the engine holds.     |
| `aquifer`           | `aquifer.klappy.dev/mcp`                | Klappy, outside unfoldingWord's accounts. Contact Klappy when it is down.                                       |

## 4. How they connect

```mermaid
flowchart LR
  subgraph Users
    W[Web chat]
    WA[WhatsApp]
    TG[Telegram]
    SG[Signal]
    AD[Admins]
  end

  W --> WC[Web client<br/>app.btservant.ai]
  WA --> WAG[WhatsApp gateway]
  TG --> TGG[Telegram gateway]
  SG --> SGG[Signal gateway<br/>Fly.io]
  AD --> AP[Admin portal<br/>admin.btservant.ai]
  AP --> BA[Baruch<br/>baruch.btservant.ai]

  WC --> E
  WAG --> E
  TGG --> E
  SGG --> E
  AP --> E
  BA --> E

  E[Engine<br/>api.btservant.ai]
  E --> AN[Anthropic API]
  E --> OA[OpenAI API]
  E --> MCP[MCP knowledge servers]
  E -. logs .-> TL[Telemetry + tail worker]
  E -. traces .-> OC[OTel collector<br/>Fly.io] --> OO[OpenObserve<br/>Fly.io]
  TL --> PH[PostHog / Zulip]
```

Solid lines are in the path of a user's message. Dotted lines are monitoring: if they
break, users are not affected.

**Choose the branch or tag every time you run a deploy workflow.** GitHub's "Run
workflow" button starts on `develop`, the default branch of every repo here. `develop`
is never the right choice for production:

- Some workflows **skip the production deploy** on `develop` and still show a green run.
  Nothing was restored. This applies to Baruch (section 4.2) and to the collector and
  OpenObserve (section 4.5).
- Some workflows have no rule and would **deploy `develop`'s unreleased code to
  production**. This applies to the web client (section 4.2) and to the WhatsApp and
  Telegram gateways (section 4.4).

After every run, open it and confirm the production deploy job ran and passed, then
run the service's health check again.

### 4.1 Engine (`bt-servant-worker`)

- **Check:** <https://api.btservant.ai/health> returns `healthy` and a version.
- **Logs:** Cloudflare dashboard → Workers & Pages → `bt-servant-worker` → Logs.
- **Restart:** a Cloudflare Worker has no restart button. Use one of these.
  - _Roll back to the previous version:_ Cloudflare dashboard → the worker → Deployments
    → choose the previous version → Roll back. This is the fastest fix when a deploy
    broke something.
  - _Redeploy a release:_ GitHub → `bt-servant-worker` → Actions → **Deploy** → Run
    workflow → choose a `v*` tag (not a branch). From a terminal:
    `gh workflow run deploy.yml --ref v<version>`. The workflow refuses anything that is
    not a release tag on `main`.
- **Do not** change or delete the secret `PARTNER_KEY_TAG_SECRET`. Changing it makes
  every partner API key stop working.

### 4.2 Web client, admin portal, Baruch

| Service      | Check                                                      | Deploy workflow (GitHub → repo → Actions) |
| ------------ | ---------------------------------------------------------- | ----------------------------------------- |
| Web client   | <https://app.btservant.ai> loads and a chat gets an answer | **deploy-cloudflare.yml**, Run workflow   |
| Admin portal | <https://admin.btservant.ai> loads the sign-in page        | **deploy-prod.yml**, on a `v*` tag only   |
| Baruch       | <https://baruch.btservant.ai/health> returns `healthy`     | **deploy-prod.yml**, Run workflow         |

Roll back the same way as the engine: Cloudflare dashboard → the worker → Deployments.

Run the web client and Baruch workflows on `main`: in "Run workflow", change the branch
from `develop` to `main`. Baruch's workflow skips the deploy on any other ref, including
`develop` and a `v*` tag, and the run still shows green. The web client's workflow has no
rule, so it deploys whatever branch is selected; every production deploy of it so far ran
on `main`.

### 4.3 Telemetry

- **Check:** <https://telemetry.btservant.ai/health> returns `healthy`.
- **Deploy:** `bt-servant-telemetry` → Actions → **deploy-prod.yml**, on a `v*` tag.
- A telemetry failure does not affect users. Fix it after the user-facing services.
- **Watch out:** the engine's config names `bt-servant-tail` and
  `bt-servant-telemetry-production` as receivers of its logs. Deploying the engine when
  either does not exist can silently disconnect the dashboard.

`bt-servant-tail` has no workflow of its own. The engine's **Deploy** workflow deploys it
in the same run as the engine.

### 4.4 Messaging gateways

| Gateway  | Check                                                                  | Restart or redeploy                                                                                                                                                         |
| -------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WhatsApp | <https://bt-servant-whatsapp-gateway.unfoldingword.workers.dev/health> | Roll back in Cloudflare, or `bt-servant-whatsapp-gateway` → Actions → **deploy.yml** on `main`                                                                              |
| Telegram | <https://bt-servant-telegram-gateway.unfoldingword.workers.dev/health> | Roll back in Cloudflare, or `bt-servant-telegram-gateway` → Actions → **deploy.yml** on `main`                                                                              |
| Signal   | <https://bt-servant-signal-gateway.fly.dev/health>                     | `fly apps restart bt-servant-signal-gateway`, or `bt-servant-signal-gateway` → Actions → **deploy.yml** on a `v*` tag. It refuses a commit whose CI on `main` is not green. |

For WhatsApp and Telegram, change the branch in "Run workflow" from `develop` to `main`.
Their workflows have no rule and deploy whatever branch is selected.

If a gateway's health check passes but messages still don't arrive, check the engine
first (section 4.1), then the provider's own status (Meta, Telegram).

The Signal gateway runs as exactly one machine with a disk that holds its Signal
registration. Do not delete the Fly volume `signal_data`, and do not scale it to more
than one machine.

### 4.5 OpenTelemetry collector and OpenObserve (Fly.io)

- **Check OpenObserve:** <https://bt-servant-openobserve-prod.fly.dev/healthz> returns
  `{"status":"ok"}`.
- **Check the collector:** <https://bt-servant-otel-collector-prod.fly.dev/> returns
  **401**. That is the healthy answer: it is refusing a request with no token.
- **Status and logs:** `fly status -a <app>` and `fly logs -a <app>`.
- **Restart:** `fly apps restart <app>`.
- **Redeploy:** `bt-servant-worker` → Actions → **Deploy OTel Collector** or **Deploy
  OpenObserve** → Run workflow → change the branch from `develop` to `main`. From a
  terminal: `gh workflow run deploy-collector.yml --ref main` or
  `gh workflow run deploy-openobserve.yml --ref main`.
  - On any ref but `main` the run only validates the config and skips both deploy jobs,
    yet it shows green. Nothing is redeployed.
  - A run on `main` deploys both the staging app and the production app. Open the run
    and confirm the job named **Deploy Collector (Production)** or **Deploy OpenObserve
    (Production)** ran and passed, not "skipped".
- These are monitoring only. If they are down, users are not affected.
- The Fly deploy tokens used by GitHub expire around 2027-08-03. Deploys of these two
  apps fail after that until the tokens are replaced.

### 4.6 MCP knowledge servers

- **Check `translation-helps` and `aquifer`:** ask each for its tool list. A healthy
  server answers 200 with a list of tools (16 and 10 on 2026-12-16).

  ```bash
  curl -s -X POST -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
    https://tc-helps.mcp.servant.bible/v2/mcp
  ```

- **Check `fia`:** the same request returns **401** without its token. That shows the
  worker is up; it does not show the tools work.
- **In the engine's logs:** `mcp_discovery_error` means a server could not be reached at
  the start of a chat. `mcp_tool_call_error` means a call to it failed. Both carry a
  `server_id`.
- **Take a broken server out of use:** admin portal → MCP servers → edit the server →
  turn off Enabled. Chats then run without it. No deploy is needed. Turn it back on the
  same way.

## 5. Known ways it fails

### 5.1 Anthropic spend limit reached (the outage of 2026-10-29 to 30)

- **What users see:** every chat fails, on every channel.
- **What the health check shows:** healthy. The health check does not call Anthropic.
- **What the engine's logs show:** `claude_fetch_http_error` with status 400,
  `invalid_request_error` and the text "You have reached your specified API usage limits.
  You will regain access on ...". Engine versions from v2.64.1 on also log one clear
  event, `anthropic_spend_limit_reached`. Production is on v2.62.6, so it does not log
  that event yet.
- **Cause:** the monthly spend limit set in the Anthropic Console was reached. On
  2026-10-29 the limit was $800, and chats failed for about seven hours.
- **Fix:** sign in to the Anthropic Console, open
  <https://console.anthropic.com/settings/limits> and raise the spend limit. Ian raised
  it to $1,200 to restore service. Service returns without a redeploy.
- **Who may raise it:** Ian or Jesse, without asking anyone first. Reach Ian first; Jesse
  is the fallback. Jaap-Jan joins this list once he has Console access (section 2).
- **Do not** try to route around it through OpenRouter; that only moves the bill.

This will happen again when a month's spending reaches the limit.

The limit was $1,200 on 2026-12-16. Issue #468 tracks warnings before the limit is
reached and the policy on how far it may be raised.

### 5.2 Anthropic is down or slow

The engine retries, then falls back to a second Claude model on its own. Logs show
`model_route_fallback`. If every route fails, logs show `model_route_chain_exhausted`.
There is nothing to restart; check Anthropic's status page and wait.

### 5.3 A deploy broke something

Roll back in the Cloudflare dashboard (section 4.1). Then tell the developers which
version was rolled back.

### 5.4 Chats answer but without Bible resources

An MCP knowledge server is down or was removed from the list. Open the admin portal's
MCP servers page and check the list is not empty. The engine logs
`mcp_global_pool_empty_over_legacy` when the list is unexpectedly empty (worker #432).
Then check each server (section 4.6). The fix belongs to whoever runs that server; in the
meantime it can be turned off in the portal.

### 5.5 Web chat users in Russia get "Sorry, I encountered an error"

- **What users see:** the web chat answers every message with "Sorry, I encountered an
  error. Please try again." Users elsewhere are fine.
- **What the engine's logs show:** `claude_fetch_http_error` with status 403 and the body
  `{"error":{"type":"forbidden","message":"Request not allowed"}}`.
- **Seen:** one on 2026-11-17 (reported from PostHog), four between 2026-11-23 and
  2026-11-30, and none between 2026-12-03 and 2026-12-10.
- **Cause:** Anthropic refuses the request. Ian's finding is that the affected users
  were in Russia. How the user's location reaches Anthropic has not been traced.
- **Fix:** point the user to BT Servant on Telegram, which worked for them. Restarting or
  redeploying does not help.
- **Nobody is alerted.** The team learned of this from a user about a month after it
  began. Until an alert exists (worker #466), search the engine's logs for status 403
  when a user reports this.

### 5.6 Long answers stop partway

- **What the engine's logs show:** `sse_stream_aborted` with `stream_abort_kind` set to
  `stall`, followed by `claude_error`. The engine gave up waiting on a stream from
  Anthropic that had gone quiet.
- **Seen:** twice in 2,745 chats in the week to 2026-12-10.
- **Fix:** nothing to restart. The user can send the message again. Many in a short time
  points to Anthropic being slow (section 5.2).

### 5.7 "Processing failed" on a broad research question

- **What the engine's logs show:** `claude_request_body_too_large`.
- **Cause:** the chat gathered more tool results than the engine's own size cap allows
  (worker #497).
- **Fix:** none for an operator. The user can ask a narrower question. Do not raise the
  cap as a quick fix; #497 tracks the proper one.

## 6. What this runbook does not cover

- Staging and dev copies of each service.
- Three other workers in the same Cloudflare account, `bt-servant-mini`,
  `bt-servant-mini-ai` and `bt-servant-mini-packs`. They belong to a separate project.
- Restoring lost data. Conversations live in Durable Objects and config in KV; no backup
  or restore procedure was found in the repos.

## 7. Sign-off

- [ ] Jaap-Jan signed in to every service in section 2 and saw the listed resources.
- [ ] Jaap-Jan ran every health check in section 4.
- [ ] Jaap-Jan rolled back and redeployed one **staging** worker.
- [ ] Jaap-Jan restarted one staging Fly app.
- [ ] Jaap-Jan is an admin on the Anthropic Console and has found the spend limit page.
- [ ] Every access gap in section 2 is closed or accepted by Ian.
