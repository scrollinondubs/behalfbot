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

Customers ask how the operator's access comes off. Offer it as an explicit last
step rather than waiting to be asked, and do it with them:

- remove the operator key and the installer key from every `authorized_keys`
  on the box (root and the bot user), and confirm SSH is refused afterwards;
- delete any temporary `/etc/sudoers.d/<user>` rule;
- path C: the customer removes the Tailscale node share.

If the customer wants the keys left on for later help, record that as an
installer followup with a date, so it is not forgotten.
