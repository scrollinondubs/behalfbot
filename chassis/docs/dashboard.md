# Dashboard

Every install gets a web dashboard with **Briefings**, **DevOps**,
**TripWires** and **CRM** tabs. **Projections** shows up once you list a paid service. Installed plugins
add their own tabs, and you can add a tab of your own by dropping one Python
file in a folder.

The code lives in `chassis/dashboard/` (FastAPI + Jinja). It runs on the host,
not in the container, because DevOps probes call `launchctl`, `docker`,
`tmux` and `ssh` there.

## Running it

It replaces the old static briefing server on the same port (8765) and keeps
its URLs working: `/<file>.html` and `/briefings/<file>.html` still serve the
rendered briefing. `chassis/scripts/briefing-server.py` now starts the
dashboard, so a launchd or systemd unit that already runs that script needs
no change beyond installing the packages.

```bash
python3 -m pip install -r chassis/dashboard/requirements.txt   # fastapi, uvicorn, jinja2, pyyaml
python3 chassis/dashboard/app.py                               # 127.0.0.1:8765
```

If the python running `briefing-server.py` is missing those packages, it logs
one line with the install command and falls back to serving the briefings
folder as static files, the way it did before. Briefing links keep working
either way.

| Env | Default | |
|---|---|---|
| `CUSTOMER_HOME` | `CHASSIS_HOME`, then `~/.behalfbot`, then `/app/customer` | Same order as `_env.sh` |
| `DASHBOARD_PORT` | `BRIEFING_PORT`, then `8765` | |
| `DASHBOARD_BIND` | `BRIEFING_BIND`, then `127.0.0.1` | Keep it on localhost; expose with `tailscale serve` |
| `INSTANCE_NAME` | `Behalf.bot` | Name shown at the top of the sidebar |
| `CHASSIS_PLUGINS_ROOT` | see below | Where plugin tabs are read from |
| `BRIEFINGS_ROOT` | `$CUSTOMER_HOME/briefings` | |
| `DISK_MAP_ROOTS` | `$HOME` plus OS system dirs | Colon-separated |

New services: render `chassis/launchd/com.behalfbot.dashboard.plist.template`
(macOS, a LaunchAgent) or `chassis/systemd/dashboard.service.template` (Linux
user unit). Run either that or `briefing-server.py`, not both: they bind the
same port.

There is no login. Keep it on `127.0.0.1` and reach it over your tailnet:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:8765
```

## Briefings

Lists `briefings/YYYY-MM-DD-<slug>.html` newest first and opens today's
`morning-briefing` (or the newest file) in a frame. Nothing to configure. The
Markdown and `md-to-briefing-html.py` are unchanged.

## DevOps

Without any config the page shows heartbeat state
(`scheduled-tasks/heartbeat-state.json`), the backups folder if one exists,
and the disk panel. To probe services, add a `dashboard.devops` block to
`$CUSTOMER_HOME/chassis.config.yaml`:

```yaml
dashboard:
  devops:
    services:
      - {label: Heartbeat dispatcher, container: behalfbot}       # docker inspect, healthcheck aware
      - {label: Ollama, http: "http://127.0.0.1:11434/api/tags"}   # any 2xx is up
      - {label: Discord bot, tmux: assistant-discord}             # tmux has-session
      - {label: Dashboard, launchd: com.behalfbot.dashboard}      # launchctl list (gui domain)
    remote_hosts:
      - {ssh: bigpoppa, containers: [n8n, nginx-proxy], sudo: true}   # docker ps over ssh
    backups_dir: backups                 # relative to CUSTOMER_HOME, or absolute
    archived_backup_targets: [old-db]    # subdirs not listed at all
    static_backup_targets: [configs]     # listed, but never go stale
    backup_stale_hours: 48
    disk_map: true                       # false hides the disk panel
```

Each service names exactly one probe: `container`, `http`, `tmux` or
`launchd`. An entry that names none, or two, shows as a note at the top of
the page instead of breaking it. The same goes for a config file that does
not parse, or a python without `pyyaml`. `remote_hosts` uses ssh in batch
mode, so the host needs key auth set up for the user the dashboard runs as.

Every subdir of the backups folder is a target. Its newest file decides its
age, and it goes red after `backup_stale_hours`.

### Disk map

`/devops/disk` is a treemap of what is using the disk. **Scan now** runs
`chassis/scripts/disk-map-scan.py` in the background (a minute or two of `du`)
and writes `state/disk-map.json`; a pidfile stops two scans running at once.
It scans `$HOME` plus `/opt /Applications /Library /private/var` on macOS or
`/opt /srv /usr /var` on Linux, and reads capacity from `df -k $HOME`. Set
`DISK_MAP_ROOTS=/path/a:/path/b` to scan something else. The script can also
run from a heartbeat on its own.

## TripWires

Short-term monitors held as data: what is being watched, last result, next
check and expiry, with cancel and archive buttons and a small add form. State
changes are POST with an origin check. Mounted on every install; the page warns
when tripwires are active but the `tripwires` heartbeat is not running. See
[`tripwires.md`](tripwires.md).

An install with its own dashboard app can mount the same tab:
`chassis/dashboard/core/tripwires.py` exposes `build_router(render, store_dir)`
and needs nothing from `tabs.py` when given a renderer. Add
`chassis/dashboard/templates` to that app's Jinja search path. Its `base.html`
needs `topbar` and `content` blocks and the shared CSS variables.

## CRM

A small contact tracker. Contacts are entered once; a **list** is anything you
track people against (an event, an outreach batch), and each membership holds
that person's status on that list: `invited`, `yes`, `maybe`, `no` or
`unknown`, a headcount, the channel you reached them on, invited and
last follow-up dates, notes, and the raw line an importer read it from.

- `/crm` lists contacts with a search box (name, email, phone, WhatsApp,
  notes) and an add form. Each contact has an edit page showing the lists
  they are on, and a delete button that also removes them from every list.
- `/crm/lists` lists the lists, with how many people are on each and the
  yes + maybe headcount.
- `/crm/lists/<id>` shows counts per status (click one to filter), the total
  headcount for yes and maybe, and one row per person with status, headcount,
  channel, last follow-up and notes editable in place. Add an existing
  contact from the form below it. Removing someone or deleting the list
  keeps the contact.

A list with **stages** is a pipeline (set them on the list form, comma
separated, in board order; blank keeps it an event list). Its page shows
counts per stage (click one to filter) and one row per **target**: an
organisation, a contact, or both, with the stage, an owner, a next step and
its due date editable in place. Add a target by picking an organisation or
naming a new one with its domain; the contact is optional and can be attached
later. Organisations are deduplicated on their domain (lowercase, no `www`).
A contact's page links them to an organisation.

A target is a deal, and a deal can have several contacts, each with a
**role** in that deal: `champion`, `decision_maker`, `budget_owner`,
`technical` (IT), `gatekeeper`, `finance` (accounting), `legal`, `user` or
`other`, plus free-text notes. The pipeline row shows them as chips, the
primary outlined. **Contacts** on the row opens the deal page at
`/crm/lists/<id>/targets/<member>`: change a role or its notes, make someone
the primary, take them off the deal (they stay in Contacts), or add a contact
already at the organisation (or any other contact) or a new one, which is
saved at the deal's organisation. The primary is who outreach writes to by
default. The role lives on the deal, not the person, so the same contact can
be the champion on one deal and the accountant on another; their own page
lists each deal with the role they hold in it.

State changes are POST with the same origin check as TripWires. Mounted on
every install.

Data lives in the chassis Postgres, tables `crm_contacts`, `crm_lists` and
`crm_memberships` (`chassis/db/migrations/003_crm.sql`), plus `crm_orgs` and
`crm_suppressions` (`004_crm_pipeline.sql`), and `crm_deal_contacts`
(`005_crm_deal_contacts.sql`), which links contacts to a membership with a
role, notes and an `is_primary` flag. `crm_memberships.contact_id` stays the
deal's primary contact: setting it moves the flag (a trigger does this, so
older writers stay correct), which is how `Store.set_primary` works; do not set
`is_primary` directly. Deleting a deal's primary contact hands the deal to its next
contact instead of deleting it. `crm_suppressions` is the
do-not-contact list (an address, or a whole domain, with a reason) that
outreach tools check before they draft anything; `Store.suppress` and
`Store.suppressed` read and write it. The dashboard runs on
the host, so it needs a DSN that reaches Postgres from the host, through the
same variables `chassis/db/connection.py` reads: `CHASSIS_PG_DSN`, then
`BEHALFBOT_PG_DSN`, then `JAX_PG_DSN`. Inside the container the host is
`postgres`; from the host it is `127.0.0.1` and the published port. Set it in
the dashboard's environment (the launchd plist or systemd unit), install
`psycopg[binary]` for the python that runs the dashboard, apply the migration
once from the chassis checkout, then restart:

```bash
CHASSIS_PG_DSN=postgresql://USER:PASSWORD@127.0.0.1:5432/chassis python3 -m chassis.db.migrate
```

Until then the tab shows what is missing (no DSN, no driver, Postgres
unreachable, or tables not created) instead of an error. The rest of the
dashboard is unaffected.

Scripts can use the same store: `chassis/scripts/_crm.py` has `Store` with
add, update and delete for contacts, lists and memberships, plus the input
cleaning the tab uses. An importer passes the source line as
`add_member(..., raw_source=line)`; the web forms never set it. `add_member`
skips a contact already on the list, but `add_contact` always inserts, so an
importer that runs more than once must match existing contacts itself (by
email, phone or name) before adding new ones.

To seed the CRM from exports the person already has (LinkedIn, Google,
iCloud, Outlook, Facebook, Instagram), use `chassis/scripts/crm_import.py`:
dry run by default, `--apply` to write, matching done as above. The optional
onboarding offer, the export path per platform and the Autopilot runbooks
that drive them are in `chassis/skills/crm-contact-import.md`.

The same importer sits behind the small **Import** control next to the
contact count on `/crm`. Upload one `.csv`, `.vcf` or `.json` export (up to
10 MB; a `.zip` is refused, unzip it and pick the contacts file). The tab
detects the format, runs the dry run and shows how many contacts are new,
already there and would be enriched (empty email or phone filled, new notes
lines appended, nothing replaced), already there with nothing new, and
skipped, with a few of the new names. **Confirm import** applies it and
returns to Contacts with a one-line result. The upload is kept server-side
between the two steps, never re-sent by the browser: one file per preview,
mode 0600, in a private directory under the system temp dir, named by a
random token. Confirm or Cancel deletes it, and anything older than 15
minutes is swept on the next upload. Uploads need `python-multipart` on the
dashboard host (in `chassis/dashboard/requirements.txt`); without it the
Import control explains what to install and the rest of the tab works.

Like TripWires, `chassis/dashboard/core/crm.py` exposes
`build_router(render, store)` for an install with its own dashboard app.
`render(request, template, context, status_code)` gets one of the
`crm_*.html` templates.

## Projections

Spend to date, projected and baseline for each paid service, with a daily
chart. The tab appears once `$CUSTOMER_HOME/config/spend-services.json` exists
and lists at least one service (restart the dashboard after creating it).

1. Copy `chassis/dashboard/spend-services.json.example` to
   `$CUSTOMER_HOME/config/spend-services.json` and keep only what you pay for.
2. Put each key in `$CUSTOMER_HOME/.env` under the name its `env` field gives.
   Keys never go in the JSON.
3. Uncomment the `spend-snapshots` block in `HEARTBEATS.md`. The first run
   backfills three billing periods.

Each top-level key is a service name you choose. `provider` says which billing
API to read and defaults to the key itself, so two Vercel teams can be
`vercel` and `vercel_client` with `"provider": "vercel"`.

| provider | Needs | Notes |
|---|---|---|
| `vercel` | `env` (token), optional `team_slug` | Billing charges export |
| `openai` | `env` (admin key) | Organization costs |
| `anthropic` | `env` (admin key) | Cost report; a workspace key shows as "needs key" |
| `github` | `env` (PAT with billing read), `user` | Per-user billing usage |
| `cloudflare` | `env` (token with billing read), `anchor_day` | Usage plus monthly plan fees |
| `turso` | `env`, `org`, optional `fixed` | Invoices; `fixed` is the plan price until there are any |
| `resend` | `env`, `fixed`, `quota`, `over_per_1000` | Counts emails sent this period |
| `fixed` | `fixed` | A flat monthly amount you enter |

Common fields: `label`, `tz` (the timezone the vendor bills in), `anchor_day`
(the day the billing period renews), `cap` (alert when the projection passes
it), `note`.

Alerts post through `chassis/scripts/alert-post.sh` (needs
`DISCORD_BOT_TOKEN`) to `_settings.alert_channel_id`, falling back to
`SPEND_ALERT_CHANNEL_ID`. With `CHASSIS_ALERT_TRANSPORT=matrix` or `both` they
go to the Matrix alerts room instead or as well. `_settings.dashboard_url` (or `DASHBOARD_URL`) adds a
link to the service's page. With no channel the alert is logged and retried
next run. `DRY_RUN=1` prints alerts instead of posting them.

**Reading the All chart.**

- The box beside each usage-billed service leaves it out of the stacked
  chart and the combined baseline line. The tiles, chip amounts and tables
  still count it. The choice rides in `?hide=a,b` and is kept per browser in
  localStorage (`projections-hidden`); "Show all" clears it. Clicking the
  name still opens that service on its own.
- Outlier clip: the y-axis tops out at 3x the 90th-percentile day (nearest
  rank, over days with any visible spend), and never below the baseline line.
  A day above that is drawn at the cap, its largest segment shrunk and marked
  with a break, and its real total is printed on top. With fewer than ten
  days of spend the 90th percentile is the tallest day, so nothing clips.
- A service with `"fetch": "receipts"` (prepaid top-ups) is drawn hatched:
  each bar is a top-up booked on the day it was paid, not that day's usage.

## Adding a custom tab

Drop a file in `$CUSTOMER_HOME/dashboard/tabs/` and restart the dashboard:

```python
# $CUSTOMER_HOME/dashboard/tabs/leads.py
from fastapi import APIRouter, Request
from tabs import page

TAB = {"label": "Leads", "prefix": "/leads", "order": 10}
router = APIRouter()

@router.get("")
def index(request: Request):
    return page(request, "Leads", "<p>Hello from a custom tab.</p>")
```

- Every `*.py` that defines both `TAB` and `router` becomes a tab under
  "Custom" in the sidebar. Files starting with `_` and helper modules that
  define neither are skipped, and the tab's own folder is on `sys.path` while
  it loads, so it can import its helpers.
- Routes are relative to `prefix`: `@router.get("")` is `/leads`,
  `@router.get("/{id}")` is `/leads/42`.
- `page(request, "Title", "<html>")` wraps raw HTML in the dashboard shell.
  `page(request, "leads.html", {...})` renders a template; set
  `TAB["templates"] = "templates"` (relative to the tabs folder) and write
  templates that `{% extends "base.html" %}` and fill `{% block topbar %}`,
  `{% block content %}` and, for extra CSS, `{% block head %}`. Set
  `{% set active_section = "/leads" %}` to highlight the tab, or leave it out
  and the URL decides.
- Shared CSS classes: `panel`, `status-table`, `stat-row` / `stat`, `pill`,
  `btn`, `muted`, `small`, `ok` / `warn` / `fail`, `table-scroll`, `subnav`.

A tab that raises while loading (including `sys.exit`) is skipped. The app
logs one line and shows the error at the top of DevOps; the rest of the
dashboard keeps working.

## How plugins add tabs

A plugin declares its tab in `openclaw.plugin.json`, paths relative to the
plugin dir:

```json
"contracts": {
  "dashboard": {
    "tab": "Dating",
    "prefix": "/dating",
    "router": "dashboard/tab.py",
    "templates": "dashboard/templates",
    "devops_panels": ["dashboard/emulator_panel.py"]
  }
}
```

- `router` is a module that defines `router = APIRouter()`, mounted at
  `prefix` under "Plugins" in the sidebar. It is imported by file path, with
  its own folder on `sys.path`, so `from helpers import x` works for sibling
  files. Render with `request.app.state.templates.TemplateResponse(request,
  "dating_review.html", {...})` (the shared Jinja environment: chassis
  templates plus every loaded tab's `templates`), or `from tabs import page`,
  the same renderer custom tabs use. Set `{% set active_section = "/dating" %}`
  (the tab prefix) in templates to highlight the tab.
- `templates` is added to the template search path. Name templates so they do
  not collide with other plugins (`dating_review.html`, not `review.html`).
- Each `devops_panels` module defines `panel()` returning
  `{"title": str, "rows": [{"label", "value", "status": "ok"|"warn"|"fail", "detail"}]}`.
  It runs on every `/devops` load, so keep it quick. A panel that raises
  shows as a fail row.
- Tabs come from the plugin root the rest of the chassis uses:
  `CHASSIS_PLUGINS_ROOT` if set, else the `resolved_root` that
  `resolve-plugin-root.sh` recorded in `$CUSTOMER_HOME/plugins-root.state.json`,
  else `$CHASSIS_HOME/plugins`, else `/app/plugins`. A plugin that is not
  installed adds nothing.
- A plugin whose module fails to import is skipped with one logged line and a
  row on DevOps: `plugin tab failed to load: <id>: <error>`.

Plugin tabs run inside the dashboard process with full access, same as core
tabs. Install plugins you trust.
