# Managed install runbook (hand-run)

How an operator runs a managed install by hand, from the customer's first
message to handoff. The installer Worker (`cloudflare/installer/`) does the
plumbing: the private channel, the key form, the Hetzner server and the SSH
transport. Everything else in this doc is the operator in the channel with the
customer, until the runbook agent exists.

Written from the first hand-run installs in December 2026: one on a Worker-made
Hetzner box, one on a server the customer built in their own Hetzner account,
one on a Windows laptop under WSL2. Each section says which of these it came from
when that matters.

**Two orders exist while the sealed key form rolls out (behalfbot#362).** The
sealed order (section 7) is the target: the operator is locked out of the box
before any customer key goes in, and never sees, holds or relays one. The
older order in sections 1 to 6 still works and is what installs used up to
December 2026; use it only when the sealed order is blocked, and say why in
the install journal. **The sealed routes only exist once the Worker is
redeployed with behalfbot#362, which needs Sean's approval.** Until then the
sealed order 404s and the older order is the only one.

Related: `docs/installer-homework.md` (what the customer prepares),
`docs/hydration.md` (what bootstrap does), `cloudflare/installer/README.md`
(the Worker's routes).

## 0. Before you start

- **Run each install in a fresh operator session.** Cache reads dominate the
  cost: a session carrying earlier installs re-reads all of it on every turn.
  Installs run in a long session cost 17 to 21M tokens each. A screenshot is
  about 100k characters of context, so ask for one only when text will not do.
- **One short step per message.** Send one action, wait for the customer to say
  "done", then send the next. If something looks wrong, ask for a screenshot
  before guessing. A list of six steps in one message is where customers get
  lost.
- **Plain steps are the main path.** The Autopilot browser extension is
  optional, and customers turn it down. Every step below works without it.

## 1. Pick the server path

| Path | When | Key form works? |
|---|---|---|
| A. Worker creates the Hetzner box | Customer has a Hetzner account and pastes an API token | Yes |
| B. Customer builds the Hetzner box | Customer would rather create the server themselves, or has no API token | Yes, once the box is pinned |
| C. Laptop under WSL2 | No server; the bot runs on the customer's own Windows machine | No (see C) |

### A. Worker-created Hetzner server

1. `POST /installs/:id/keyform {"user": "<bot>", "items": ["hetzner_token"]}`,
   send the customer the `url` from the reply.
2. `POST /installs/:id/hetzner-server`. It falls back across server types and
   locations when stock is out.
3. `POST /installs/:id/probe {"check": "operator_key"}` adds the operator key to
   root's `authorized_keys`, then SSH in and check the host key against
   `host_key_fp`.

### B. Customer-built Hetzner server

1. Give the customer the operator public key (`OPERATOR_SSH_PUBKEY` in
   `cloudflare/installer/src/install.ts`). They create the server in the Hetzner
   console with that key selected: Ubuntu 24.04, type CX33. When CX33 is sold
   out, CPX32 is the closest match.
2. SSH in as root. **Have the customer confirm the host key fingerprint** before
   you pin it. This box was not made by the Worker, so its host key was not set
   by construction, and first-use trust alone is not enough. Compare the
   `SHA256:` value your SSH client shows with one the customer gets from the box
   by a route other than your SSH connection, and only pin it if they match.
3. Pin it: `POST /installs/:id/server {"server_ip": "<ip>", "host_key_fp": "SHA256:..."}`.
   The reply carries `public_key`, the install's own installer key.
4. Append that `public_key` line to `/root/.ssh/authorized_keys` on the box.
5. `POST /installs/:id/probe {"check": "operator_key"}`. A `code` of 0 proves the
   Worker can reach the box over the pinned transport, so the key form will
   work.

### C. Laptop under WSL2 (Windows 11, Ubuntu 24.04, Tailscale)

The bot only runs while the laptop is awake. Say so before you start.

1. Customer, in an admin terminal (Win+X > Terminal (Admin)):
   `wsl --install -d Ubuntu-24.04`, reboot, then create the Ubuntu user when the
   window opens.
2. Turn on systemd. In `/etc/wsl.conf`:

   ```ini
   [boot]
   systemd=true

   [network]
   generateResolvConf=false
   ```

   then `wsl --shutdown` from Windows and reopen Ubuntu.
3. **Fix DNS for Go programs.** WSL's DNS tunnelling resolver (`10.255.255.254`)
   answers glibc programs but not Go ones, so `dockerd`, `buildkit` and
   `containerd` fail to resolve anything. With `generateResolvConf=false` set
   above, write a static resolver:

   ```bash
   sudo rm -f /etc/resolv.conf
   printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n' | sudo tee /etc/resolv.conf
   ```

4. Tailscale inside Ubuntu: `curl -fsSL https://tailscale.com/install.sh | sh`,
   `sudo tailscale up`, then `sudo tailscale set --accept-dns=false` so
   Tailscale does not replace the static resolver. The customer shares the node
   with the operator's tailnet.
5. SSH: if the customer's tailnet policy refuses Tailscale SSH, install
   `openssh-server`, put the operator key in the user's `authorized_keys`, and
   add a temporary `/etc/sudoers.d/<user>` NOPASSWD rule. Both come out at
   handoff (section 6).
6. **The key form cannot deliver to a laptop**: it needs a `server_ip` the
   Worker can reach. Have the customer paste each key into a one-off prompt on
   the box instead, so the value never goes through chat:

   ```bash
   read -rs -p 'Paste the bot token, then Enter: ' v && mkdir -p ~/.claude/channels/discord && \
     printf 'DISCORD_BOT_TOKEN=%s\n' "$v" > ~/.claude/channels/discord/.env && \
     chmod 600 ~/.claude/channels/discord/.env && unset v && echo saved
   ```

7. Autostart without admin rights. `schtasks /sc onlogon` needs admin, so use
   the Startup folder instead. The customer saves this as `<bot>.vbs` in
   `shell:startup`:

   ```vbs
   CreateObject("WScript.Shell").Run "wsl.exe -d Ubuntu-24.04 -u root -- sleep infinity", 0, False
   ```

   It keeps the WSL VM, and with it systemd and the bot's timer, running from
   login, with no window.

## 2. Discord app

1. Customer creates a private server for the bot, then an application at
   discord.com/developers/applications. **A first-run survey appears: pick
   "Build a Bot", then "Continue to Portal".**
2. Bot page: turn on Message Content Intent, then Reset Token. The token goes
   into the key form (`discord_bot_token`), or the on-box prompt on path C.
3. Ask for the **Application ID** (General Information) and send back the invite
   link yourself, so the customer skips the OAuth2 URL builder:

   ```
   https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot%20applications.commands&permissions=309774642256
   ```

   Those permissions include Manage Channels and Manage Webhooks, which the next
   step needs.
4. Create the briefings and ops channels and webhooks with the bot token
   instead of asking the customer to. Once the bot is in the server, as the bot
   user, from the chassis clone:

   ```bash
   python3 chassis/scripts/discord-create-webhooks.py --customer-home ~/.behalfbot
   ```

   It writes `BRIEFINGS_WEBHOOK_URL`, `OPS_WEBHOOK_URL` and the
   `DISCORD_*_CHANNEL_ID` values into the customer `.env` and prints only key
   names. `--primary-channel <name>` if the conversation channel is not
   `#general`.

## 3. Customer env and config

The customer env file is **`~/.behalfbot/.env` (`CUSTOMER_HOME`)**, not the
compose file `~/behalfbot/.env` next to `docker-compose.yml`. Bootstrap reads:

| Key | Where it comes from |
|---|---|
| `INSTALLER_DISCORD_USER_ID` | The customer's numeric Discord user id |
| `CHASSIS_PRINCIPAL_USER_ID` | Same id (the principal-policy hook and the remote kill switch read it) |
| `INSTANCE_NAME` | The bot's display name. Accents are fine (`Zoë`). |
| `DISCORD_PRIMARY_CHANNEL_ID` | Step 2.4, or by hand |
| `DISCORD_OPS_CHANNEL_ID`, `DISCORD_ALERTS_CHANNEL_ID`, `DISCORD_BRIEFINGS_CHANNEL_ID` | Step 2.4 |
| `BRIEFINGS_WEBHOOK_URL`, `OPS_WEBHOOK_URL` | Step 2.4 |

`~/.behalfbot/chassis.config.yaml` needs `identity.assistant.name` set to the
same name as `INSTANCE_NAME`: the bot-identity pre-flight fails without it. Set
`identity.principal.full_name` too, or CLAUDE.md calls the customer "the
principal".

## 4. Bootstrap

Bootstrap now does three things operators used to do by hand:

- **CLAUDE.md** is rendered from `chassis/CLAUDE.md.template`
  (`chassis/scripts/hydrate-claude-md.py`), and the output names every
  placeholder that fell back to a default. Edit those by hand.
- **Discord `access.json`** gets the keys the Discord plugin reads (`dmPolicy`,
  `allowFrom`, `groups`), not just the chassis record. Without them the bot
  ignores every message.
- **The pre-flight** accepts accented names.

The key form writes the Discord token as root. A Worker without the ownership
fix (behalfbot, December 2026) left `~/.claude/channels` owned by root, and the
bot could not read its own token. If the bot logs that it cannot read
`~/.claude/channels/discord/.env`, run `chown -R <bot>:<bot> /home/<bot>/.claude`.

## 5. Claude login

In the bot's tmux session, `claude` asks for the theme, then the login. The
login URL is short now (`claude.ai/oauth/authorize?...`). The customer opens it,
approves, and pastes back the code shown, which has the form `<code>#<state>`;
paste the whole string. Trust the folder. In the MCP server picker, **untick
every server that has no key yet** (Notion; GitHub if there is no PAT), or each
session starts with failing servers. Accept bypass-permissions mode, then
`/plugin install discord@claude-plugins-official` at user scope, and restart.

The customer DMs the bot. A reply means the install works end to end.

## 6. Handoff and access removal

**An install is done when this says READY, not before.** As the bot user, on the
server, before any access comes off:

```bash
bash ~/behalfbot/chassis/scripts/install-check.sh
```

It compares the install with what every install must have: safety rules, hooks,
kill switch, private key files, vault, second brain with a map, keep-alive,
scheduled jobs, conversation limit, backups, and the server's SSH, firewall and
updates. Each gap comes with its fix. It prints names, never values, so after a
lockout (section 7) the owner can run it and paste the result.

- The owner may turn a part down. Write it in
  `~/.behalfbot/state/install-check/waived` as `<name> <date and reason>`. Safety
  rules, guardrails and private key files cannot be skipped.
- Do not mark the install done in the installer while it says NOT READY. Put the
  READY line in the install's record.
- Bootstrap finishing, or the bot answering, does not mean the install is done.

Customers ask how the operator's access comes off. Offer it as an explicit last
step rather than waiting to be asked, and do it with them:

- remove the operator key and the installer key from every `authorized_keys`
  on the box (root and the bot user), and confirm SSH is refused afterwards;
- delete any temporary `/etc/sudoers.d/<user>` rule;
- path C: the customer removes the Tailscale node share.

If the customer wants the keys left on for later help, record that as an
installer followup with a date, so it is not forgotten.

## 7. Sealed order: lock out first, then keys (behalfbot#362)

The rule: **we must never be able to see a customer key, whatever the
process.** The Worker, Jax and Autopilot hold ciphertext at most. Every step
that touches a key runs on the box, as the box, after the operator's access
is gone.

| Step | Who | Where |
|---|---|---|
| 7.1 Vanilla box | operator | paths A, B or C above, no customer keys |
| 7.2 Box keypair | operator, as root on the box | `key-intake.py init` |
| 7.3 Register the box key | operator | `PUT /installs/:id/box-key` |
| 7.4 Customer's own way in | customer | Hetzner console, or their laptop |
| 7.5 Lock the operator out | operator, then verified | box + Worker probe |
| 7.6 Check the fingerprint | customer | their own console |
| 7.7 Sealed key form | customer | browser |
| 7.8 Key intake | the box | systemd timer, or the customer runs it |
| 7.9 Ready the box | operator, before 7.5 | the box |
| 7.10 `sudo behalfbot-finish` | customer | their own console |

### 7.1 Vanilla box

Provision as in section 1: Hetzner box (A or B) or the WSL2 laptop (C), the
chassis clone, the bot user, Docker. No customer secrets yet. **The Hetzner
API token is the exception and stays on the plaintext key form**
(`POST /installs/:id/keyform {"items": ["hetzner_token"]}`). It is the
Worker's own credential for creating the box in the customer's project, it
never goes to the box, and close deletes it. The sealed form refuses it.

### 7.2 Box keypair

On the box, as root, from the chassis clone:

```bash
sudo python3 chassis/scripts/key-intake.py init \
  --worker https://behalfbot-installer.sean-8a1.workers.dev \
  --install <install_id> --user <bot>
```

It makes an RSA-4096 keypair and a random fetch token, both root 0600 under
`/etc/behalfbot/key-intake/`; copies itself to
`/usr/local/sbin/behalfbot-key-intake` (root-owned, so the bot user cannot
change what root runs); and starts `behalfbot-key-intake.timer`, which pulls
once a minute. It prints one JSON line of public values: `public_key`, `fp`,
`token_sha256`. The token itself never leaves the box.

### 7.3 Register the box key

```bash
curl -sS -X PUT -H "Authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  --data '{"public_key": "<public_key>", "token_sha256": "<token_sha256>"}' \
  https://behalfbot-installer.sean-8a1.workers.dev/installs/<install_id>/box-key
```

The reply's `fp` is computed by the Worker and must equal the `fp` from 7.2.
Registering a different key later voids any open sealed form and any stored
blobs, and is journaled.

### 7.4 Customer's own way in

After lockout the customer is the only one who can type on the box, so they
need a working login first. **Default: their own SSH key, from their own
terminal** (first sealed install, behalfbot#366: the Hetzner web console would
not take a pasted password, while copy and paste and Ctrl-b work fine in the
customer's own Terminal). Before lockout, the customer runs this on their Mac
or Linux machine and pastes the one line it prints into the channel. It is a
public key, safe to share:

```bash
[ -f ~/.ssh/id_ed25519.pub ] || ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519; cat ~/.ssh/id_ed25519.pub
```

The operator appends it to `/root/.ssh/authorized_keys` with a comment naming
the customer, and the customer runs `ssh root@<ip>`. Give them `host_key_fp`
to compare with the fingerprint SSH shows on first connect, then have them run
`whoami`. Do not go on until they see `root`. They keep this terminal open
for 7.6 and 7.10.

Fallback, a customer without a terminal: the Hetzner root password and web
console. Hetzner Console > the project > **click the server's name** (the
"..." menu in the server list has no password reset) > **Rescue** tab, scroll
past both red buttons (**do not enable rescue**: it reboots into a recovery
system) to **Root password** > Reset. Then the `>_` button, log in as root,
`whoami`. Path C: the laptop is theirs already; they open the Ubuntu terminal
and run `sudo -v`.

### 7.5 Lock the operator out

Before any key goes in. With the customer watching in the channel:

1. Remove the installer key (the `behalfbot-installer-<install_id>` line) from
   every `authorized_keys` on the box, root and the bot user.
2. Delete any temporary `/etc/sudoers.d/<user>` rule.
3. Remove the operator key (`jax-installs`) last, from the same session.
   Path C: the customer also removes the Tailscale node share.
4. Verify: `POST /installs/:id/probe {"check": "true"}` must now fail, and a
   fresh `ssh root@<ip>` from the operator must be refused. **Never verify with
   the `operator_key` probe: it adds the key back.** Do not use
   `POST /installs/:id/close` for lockout either: it also deletes the channel.

The day-14 close will report to ops that it could not remove the installer key
from the box. That is expected after a lockout; the key is already gone.

Accepted trade: after this we cannot debug the box unless the customer grants
access again for a while. If they do, record a followup to remove it again.

### 7.6 Check the fingerprint

The customer, in the console from 7.4, runs:

```bash
sudo behalfbot-key-intake fingerprint
```

### 7.7 Sealed key form

`POST /installs/:id/sealed-form {"items": ["discord_bot_token", "github_pat", ...]}`
(admin) answers `{url, expires_at, box_key_fp}`. Send the customer the `url`.
The page shows the fingerprint of the key it really encrypts to, computed in
their browser. **It must match what 7.6 printed.** If it does not, they stop
and paste nothing.

Each value is checked against the item's pattern in the browser, then
encrypted there to the box key with RSA-OAEP (SHA-256). The Worker accepts
only exact ciphertexts, keeps them 24 hours at most, and the link works once.
For a second batch, mint a new link.

### 7.8 Key intake

The box timer picks the blobs up within a minute, decrypts them locally,
writes each value to the file and variable `KEY_ITEMS` names (as the bot
user, mode 0600), and acks, so the Worker deletes them. The install journal
shows `box acked and Worker deleted sealed blobs: <items>`. The customer can
also run it by hand: `sudo behalfbot-key-intake pull` prints only item names.

### 7.9 Ready the box before lockout

After lockout the customer can only type into the Hetzner web console, where
copy and paste is unreliable, so the whole on-box setup is one short command
(7.10). Everything it reads has to be on the box before 7.5. None of it is a
secret. As the operator, while you still have root:

1. Provision (7.1): bot user, chassis clone at `~<bot>/behalfbot`, customer
   home at `~<bot>/.behalfbot`, Docker, the derived image and the compose
   `.env` and override. **Build the image now**: the finisher runs bootstrap in
   it and does not build it.
2. `key-intake.py init` (7.2). It also installs
   `/usr/local/sbin/behalfbot-finish`, root-owned. Check it is there.
3. Register the box key (7.3).
4. Fill the customer `.env` (`~<bot>/.behalfbot/.env`):

   | Key | Value |
   |---|---|
   | `INSTANCE_NAME` | The bot's display name. Required. |
   | `INSTALLER_DISCORD_USER_ID` | The customer's numeric Discord user id. Required. |
   | `CHASSIS_PRINCIPAL_USER_ID` | Same id. |
   | `DISCORD_PRIMARY_CHANNEL_ID` | The conversation channel, if the customer can give you its id. Otherwise the webhook step sets it from `#general`. |
   | `CLAUDE_MODEL` | Optional. `claude-opus-5-5` when the customer's plan includes Opus; adds `--model` to the session. |

   Set `identity.assistant.name` and `identity.principal.full_name` in
   `chassis.config.yaml` (section 3). The finisher stops at step 0 with a
   plain message if `INSTANCE_NAME` or the Discord user id is missing.
5. The customer's Discord server, app and invite (section 2, steps 1 to 3)
   can happen before or after lockout, but the bot must be in their server
   before they run the finisher: it creates `#briefings` and `#ops` there.

Then lock out (7.5), and send the sealed form link (7.7) with the
fingerprint check (7.6).

### 7.10 The customer types `sudo behalfbot-finish`

In the console from 7.4, logged in as root (so `sudo` is optional), the
customer types:

```bash
sudo behalfbot-finish
```

It reads the bot user from the key-intake config and the names from the
customer `.env`, and prints plain progress, never a value:

1. **Your keys.** Pulls the sealed keys now and waits (up to 20 minutes,
   checking every 20 seconds) until the Discord bot token is on the box. The
   customer can run it before or after filling in the sealed form.
2. **Discord channels.** As the bot: `discord-create-webhooks.py`. Skipped if
   both webhook URLs are set.
3. **Setting up the assistant.** As the bot, from `~/behalfbot`, the same
   bootstrap as the hand-run:
   `docker compose -f docker-compose.yml run --rm -e CHASSIS_HOME=/app -e BOT_NAME=<bot> -e INSTANCE_NAME=<Name> chassis bootstrap`.
   Skipped on a re-run once it has succeeded
   (`~/.behalfbot/state/finish-bootstrap.done`).
4. **Who may talk to the bot.** Checks `access.json` allowlists
   `INSTALLER_DISCORD_USER_ID`, and runs `bootstrap-discord-access.sh` if not.
5. **Claude settings.** Installs the Discord plugin with
   `claude plugin install discord@claude-plugins-official --scope user`
   (no login needed), and pre-answers the screens before the login: theme and
   onboarding (`hasCompletedOnboarding`), folder trust for `/app/customer`,
   and bypass mode (`skipDangerousModePermissionPrompt`). MCP servers whose key
   is still a `<PLACEHOLDER>` in `.mcp.json` start disabled
   (`disabledMcpjsonServers`), the rest enabled.
6. **Keep the bot running.** Writes `~<bot>/<bot>-discord-up.sh`, which starts
   tmux session `<bot>-discord` running
   `docker compose run --rm -it -e DISABLE_AUTOUPDATER=1 --name <bot>-discord chassis claude --channels plugin:discord@claude-plugins-official --dangerously-skip-permissions --effort high`
   (plus `--model` from `CLAUDE_MODEL`), and the `<bot>-discord.service`
   (oneshot, `User=<bot>`, `KillMode=process`, or systemd kills the tmux
   server as soon as the oneshot exits) and `<bot>-discord.timer` (every 5
   minutes). Without systemd it says so and starts the session once.
   Every 5 minutes the same script also runs `usage-limit-watch.sh`, which
   handles Claude's usage-limit menu (see "Bot is up but not answering"), and
   `conversation-tidy.sh` (see "Keeping the conversation small").

Then the login. It prints what comes next and waits for Enter:

> Type /login and press Enter, choose 1 (Claude account with subscription),
> open the link it shows on your phone or computer, approve, then paste the
> code back here and press Enter. When it says you are logged in, press
> Ctrl-b, let go, then press d. That leaves the bot running.

It attaches them to the tmux session as the bot. Claude starts straight at its
prompt with "Not logged in · Run /login": no theme, trust or bypass screen.
The login code is pasted only on their console; we never see it. When they
detach, the finisher sees `~/.claude/.credentials.json` and restarts the
session once, because **Claude ignores `--channels` until it is logged in**
("Channels are not currently available"), so the session that did the login
has Discord off. Then it tells them to DM the bot.

On any failure it prints the step and one line to send us:
`behalfbot-finish stopped at step N`, with a photo of the screen. The details
are in `/var/log/behalfbot-finish.log` (root only). Running it again carries
on from where it stopped.

**Seen on the first real box (behalfbot#366, December 2026):** theme, trust
and bypass screens were all skipped as designed. Two things were not:

- Claude Code 2.1.333 asks "Try the new fullscreen renderer?" after the
  restart and waits, so the first Discord message shows "typing" and then
  nothing. The finisher now sets `fullscreenUpsellSeenCount` to skip it. That
  key is read from a live `~/.claude.json` and not yet confirmed to suppress
  the dialog on a fresh box: if it still shows, the customer picks
  "2. Not now".
- A Claude Team or Enterprise seat blocks channels by org policy until the
  Owner turns them on, and Claude then drops Discord messages silently. The
  finisher now checks the restarted session for that notice and stops with the
  fix in plain words; homework asks about it before the slot.

The finisher now also starts the dispatcher (`docker compose up -d chassis`,
behalfbot#365), and when a `github_pat` has arrived it points the github MCP
server at `${GITHUB_PAT}`, adds `GH_TOKEN=${GITHUB_PAT}` and
`GIT_CONFIG_GLOBAL=/app/customer/state/gitconfig` to the customer `.env`, and
writes the agent account's git identity there (the container's `$HOME` does
not survive a restart). A PAT sent after the finisher ran needs one more
`sudo behalfbot-finish` and a session restart.

### Known limits

- **The Worker serves the form and its JavaScript**, so a malicious or
  compromised Worker could serve a page that encrypts to a key of its own.
  The fingerprint check in 7.6 and 7.7 is the defence, and it only works if
  the customer really compares the two. A follow-up has the customer's own
  bot post the fingerprint in their own server, so it does not depend on a
  console.
- **The box timer calls the Worker every minute for good.** Before the box
  key is registered, and after close, each call gets a 401. Cheap, but noisy
  in the Worker logs; stopping the timer once intake is done is a follow-up.
- **The box keypair is made while the operator still has root (7.2).** An
  operator who copied it then could open later blobs. Customers who want to
  rule that out run `sudo behalfbot-key-intake init --rotate ...` from their
  own console after lockout, and we register the new key; the fingerprint
  check then covers the new key.
- **The values are plaintext on the box**, in the bot user's env files, as
  before. The sealed form protects the path to the box, not the box.

## 8. Porting a running install to a new host (laptop -> Hetzner)

Proven on Martina/Lili, 2026-12-13 (WSL2 laptop -> Hetzner CX-class box, about 1.5 h). Reuse the existing install record; no new booking.

1. **New box**: path A or B above (`/keyform hetzner_token` -> `/hetzner-server` -> `/probe operator_key`), then `install-vps-provision.sh <ip> <bot> <Name> <tz>`. Do not start any service yet.
2. **Reach the laptop without Tailscale.** WSL Tailscale often comes back logged out, and re-sharing the node into the operator's tailnet is avoidable. Use a reverse tunnel instead:
   - On the laptop: `openssh-server`, the operator key in the bot user's `authorized_keys`, a temporary `NOPASSWD` sudoers file, and `ssh-keygen` (it prints the laptop's public key).
   - On the box: add the laptop key to root as forwarding-only: `restrict,port-forwarding,permitlisten="localhost:2222",command="/bin/sleep infinity" ssh-ed25519 ...`.
   - The laptop runs `ssh -o ServerAliveInterval=30 -N -R localhost:2222:localhost:22 root@<ip>` and leaves it open. The customer must answer the first-connect prompt within sshd's 2-minute LoginGraceTime, or it closes with "Connection closed".
   - The operator reaches the laptop with `ssh -o ProxyCommand="ssh -W %h:%p root@<ip>" -p 2222 <bot>@localhost`. A bare `-J` uses the wrong key.
3. **Box pulls, operator never holds data.** Make a throwaway key on the box (`/root/.ssh/port_pull`), add its pubkey to the laptop, and `rsync -e "ssh -i /root/.ssh/port_pull -p 2222"` from the box. Secrets (`.env`, `~/.claude` login) go laptop -> box only.
4. **Inventory from the source, not a summary**: `docker inspect` mounts, `docker volume ls`, `ls -A ~`, `crontab -l`, system and `--user` timers. Typical set: `~/.behalfbot/`, `~/.claude/`, `~/.claude.json`, the up script, the unit files, uncommitted `INSTALL_PROFILE.md` / override in the chassis clone, and the Postgres volume (via `pg_dump`). Check that `id <bot>` uid/gid match on both ends.
5. **Merge env, don't overwrite**: keep the box's compose `.env` (socket GID differs) and carry only `POSTGRES_PASSWORD`, `INSTALLER_DISCORD_USER_ID` and `INSTANCE_NAME`, box to laptop by pipe, never printed. Update `target_runtime` / `host_class` in the profile.
6. **Order**:
   1. First rsync pass while the laptop still runs.
   2. Disable every auto-start on the laptop: system timer, `--user` timer, and the Windows Startup `.vbs` (the customer deletes it).
   3. Stop the bot and heartbeats, `pg_dump -Fc`, record per-table `n_live_tup`, then stop Postgres.
   4. Delta rsync.
   5. On the box: `compose up -d postgres`, `pg_restore --clean --if-exists --no-owner`, diff the counts, `compose up -d`, then install and enable the system timer.
   6. If the laptop never ran bundled Vaultwarden, stop it and set restart=no on the box.
7. **Verify with the bot**: ask it where it runs and something only its memory holds.
8. **Handoff**: remove the operator key, the sudoers file and the pull key from the laptop. Swap the forwarding-only line for the customer's full key on root. The customer runs `ssh root@<ip>` themselves. Then remove `jax-installs` and the installer key from the box and confirm refused. Set `PasswordAuthentication no` (bots start guessing within minutes). The customer runs `sudo systemctl disable --now ssh ssh.socket` on the laptop. On 24.04 the socket re-activates ssh if only the service is disabled.

## 9. Vault

Every install has its own Vaultwarden, for the bot's keys. **The owner sets it
up**, because it asks for the master password and nobody else should see that.
In their own terminal, on the server, as root:

```bash
su - <bot> -c 'bash ~/behalfbot/chassis/scripts/vault-setup.sh'
```

It starts Vaultwarden (reachable only from the server), asks for an email and a
new master password, creates the account, copies the bot's keys into the vault
and reads each one back. It prints key names, never values, and does not restart
the bot. From then on the vault and the bot's key files are kept in step every 5
minutes, in both directions: the key form still writes to `.env`, and the vault
picks it up. If both changed, the vault wins. Nothing is ever deleted.

Tell the owner two things:

- **The bot can open this vault by itself**, so its password is on the server in a
  file only the bot's user can read. It is not a place for the owner's own
  passwords, and the master password must be a new one.
- **To change a key, change it in the vault.** The bot's key file follows within 5
  minutes, and the bot itself uses it from its next start.

This is how the reference install works too: the vault is the source, and the
bot loads its keys from a file on the server that only its user can read.

The owner can look inside from their own computer: `ssh -L 8222:localhost:8222
root@<ip>`, then http://localhost:8222.

The bot uses `python3 /app/customer/scripts/vault.py list | get <name> | put <name>`.

`rbw` in images up to December 2026 does not work: `rbw-agent` was never copied in.
`hydrate-env-from-vw.sh` needs it, so it needs a newer image. `vault.py` does not.

## Bot is up but not answering

**First check: the usage-limit menu.** When the owner's Claude plan hits its
5-hour or weekly limit, Claude Code opens a "What do you want to do?" menu that
blocks every message. tmux, claude and the channel plugin all look healthy, and
the menu stays open after the limit resets and after the owner buys credits.

`chassis/scripts/usage-limit-watch.sh` handles it within about 5 minutes: it DMs
the owner once with the reset time, checks whether Claude answers again, then
presses Escape and has the bot catch up. Log:
`~<bot>/.behalfbot/logs/usage-limit-watch.log`.

The limit can also show without a menu, as a plain "You've hit your monthly
spend limit" above an empty input box. The script handles that too. **Adding
credits does not lift that one:** the owner has to raise the monthly spend limit
at https://claude.ai/settings/usage.

By hand, as the bot user:

```bash
tmux capture-pane -p -t <bot>-discord | tail -15
tmux send-keys -t <bot>-discord Escape
```

**Only ever press Escape on that menu.** Enter or a number can buy credits or
upgrade the owner's plan.

Installs set up before this shipped need it turned on once, as root on the
server. The bot keeps running:

```bash
su - <bot> -c 'git -C ~/behalfbot pull --ff-only && bash ~/behalfbot/chassis/scripts/enable-usage-limit-watch.sh'
```

It prints `<bot>-discord: on`. The old start script is kept next to the new one
as `.bak`.

## Keeping the conversation small

Claude re-reads the whole conversation at every step, so a session that never
starts fresh gets more expensive every day. One install reached 680k tokens in
8 days; a single message after a quiet spell then cost about USD 4.10, and three
of them used most of the owner's USD 20 of credits (behalfbot#381).

`chassis/scripts/conversation-tidy.sh` runs every 5 minutes from
`~/<bot>-discord-up.sh` and does two things, without restarting anything:

- **Limit.** Types `/autocompact 200k`, so Claude summarizes the conversation at
  200k tokens instead of near 1M. No model call.
- **Nightly clear.** From 04:00 server time, once the chat has been quiet for 30
  minutes, it asks the bot to save its notes. Once they are saved it types
  `/clear`. No notes, or the owner keeps writing: nothing is cleared that night.

Log: `~<bot>/.behalfbot/logs/conversation-tidy.log`. The owner can change both in
`~/.behalfbot/.env`, with no restart:

```
CONVERSATION_LIMIT=200k
CONVERSATION_CLEAR_HOUR=4
```

Either takes `off`.

**Never restart a container install to get a fresh conversation.** The session
container runs with `--rm`, so everything outside the mounted folders is deleted.
Type `/clear` in the tmux session instead.

Installs set up before this shipped need it turned on once, as root on the
server. The bot keeps running:

```bash
su - <bot> -c 'git -C ~/behalfbot pull --ff-only && bash ~/behalfbot/chassis/scripts/enable-conversation-tidy.sh'
```

It prints `<bot>-discord: on`.
