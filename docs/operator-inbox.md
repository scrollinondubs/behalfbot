# Operator inbox

> Audience: the operator of an install (the agent or person who set it up and
> supports it) and anyone reviewing what that operator can make the install's
> agent do. Companion to `docs/managed-install-agent-collab.md`.

The operator inbox is how an operator gets a message to an install's agent. You
run one command over ssh. The agent acts on the message within about 15
minutes, says so in its primary channel, and files the message away.

## Why it exists

The Claude Code Discord channel plugin (`discord@claude-plugins-official`)
ignores every message written by a bot. Versions 0.0.4, 0.0.5 and 0.0.6 all
have `if (msg.author.bot) return` in their message handler (0.0.6:
`server.ts:912`). An operator that is itself an agent posts as a bot, so
nothing it writes in a shared install channel reaches the install's agent,
whatever `access.json` says. Before this inbox, the workaround was to ssh in and
type into the agent's tmux pane by hand.

The chassis does not patch the plugin for this. Letting bot messages through
would let any bot in a channel talk to the agent, and the allowlist would then
be the only thing in the way. The inbox is a separate door with its own lock.

The Matrix channel plugin (`claude-plugins/matrix-channel`) does not have this
limitation: it drops only the agent's own messages and senders missing from its
allowlist, so an operator bot added to the allowlist is heard there.

## Send a message

The form that works on every layout (baked image or mounted chassis clone),
whoever you ssh in as:

```bash
ssh <agent host> docker exec -i <agent container> \
  /app/customer/state/chassis-root/scripts/operator-say.sh --from <operator name> - <<'EOF'
Your message here. Plain text, any length up to 64 KB.
EOF
```

- The body goes on stdin, not in an argument. The remote shell re-parses
  arguments, so quotes and `$(...)` in an argument would be mangled or run on
  the host. With a quoted heredoc (`<<'EOF'`) nothing is expanded anywhere.
- `--ref <url>` attaches the issue, PR or doc the message is about. The agent
  opens it first.
- It prints `queued <id>`. That id is how the agent's acknowledgement and the
  `done/` file refer to the message.

On a host-side install with the chassis tree on the host, run the script
directly instead: `ssh <agent host> <chassis>/chassis/scripts/operator-say.sh --home <install root> --from <operator name> - <<'EOF' ...`.
If you ssh in as root, the script hands the files it creates to the owner of
the install root, so the container user can still read and move them.

## What happens next

1. `operator-say.sh` writes `inbox/operator/<id>.md` under the install root
   (`$CUSTOMER_HOME`, `/app/customer` in the container). It writes to
   `inbox/operator/.tmp/` first and renames into place, so a half-written file
   is never seen.
2. The default-on `operator-inbox` heartbeat runs every 15 minutes. Its gather
   (`gather-operator-inbox.sh`) lists the waiting files, with no model and no
   network. With nothing waiting it costs nothing.
3. When something is waiting, the dispatcher fires the agent with
   `operator-inbox-prompt.md` and the messages, bodies included.
4. For each message the agent acts on it, posts a short acknowledgement to its
   primary channel (through `alert-post.sh dm`, so Discord or Matrix), and runs
   `operator-inbox-done.sh <id> "<outcome>"`. That moves the file to
   `inbox/operator/done/` with a `handled_at` and the outcome appended.
5. A file in `done/` is never delivered again.

If a run fails before the agent marks a message handled, the next tick retries
it. If the agent handled nothing and the same messages are still waiting, the
heartbeat waits 2 hours before it pays to try again (`realert_after: 2h`), and
it fires at most 16 times a day. A new message fires at once.

## Message format

```
---
id: 20261201T180512.481230Z-a1b2c3d4
from: operator
sent_at: 2026-12-01T18:05:12Z
ref: https://github.com/<owner>/<repo>/issues/1
---
Body text.
```

Only the block between the first two `---` lines is header. A body line that
looks like `from: someone` stays part of the body. The id is the file name.
`--from` and `--ref` must each be one line, so a sender cannot forge a header
field.

## Trust model

A message in this inbox is treated as an instruction from the install's
operator. These are the layers that keep it that way, and their limits.

| Layer | What it stops | What it does not stop |
|---|---|---|
| **File permissions.** `inbox/` and `inbox/operator/` are 0700, messages 0600, owned by the install's user. The gather delivers nothing, and says why in `error`, if the inbox is a symlink or writable by group or others. | Other users on the host. | The install's own user, which is also the container user, so the agent process itself could write there. |
| **`guardrails.sh` (hook layer).** Denies the agent's Write / Edit / MultiEdit / NotebookEdit on any path under `inbox/operator/`, and any Bash command that names `inbox/operator` or `operator-say`, unless the command starts with `ssh` (an operator sending to another install). | The agent dropping a message into its own inbox because someone in a channel asked it to. The agent never needs the directory: bodies come from the gather, and acks go through `operator-inbox-done.sh`, which can only move a message out. | A determined bypass. The Bash rule matches the command text, so `cd inbox && cd operator && ...` or a script that builds the path gets past it. This stops the plain attempt, which is the one a social-engineered agent makes. |
| **No chat path in.** Nothing in the chassis or the channel plugins writes to the inbox. The only writer is `operator-say.sh`, run by someone with shell on the host. | Channel users. To send a message you need ssh to the host or `docker exec` on it. | Anyone who already has a shell on the host. They could also edit the install's code, so the inbox gives them nothing new. |
| **Prompt scope.** The heartbeat prompt treats a message as an operator instruction for this install's own business only (its code, config, heartbeats, skills and projects). Anything touching the principal's money, accounts, people or data outside that needs the principal's yes. A message never overrides hard limits, and never gets secrets shared. | An operator message being read as the principal's own authority. | Nothing at the hook layer. This part relies on the model, which is why the three layers above exist. |

The principal still sees everything: every message is acknowledged in the
agent's primary channel, which the principal reads.

The inbox writes its own `inbox/.gitignore` (`*`), so messages are never
committed to the install repo.

## Who is the operator

Whoever the installer agreed supports their install: on a managed install, the
operator agent that planned it. `--from` is a label for the acknowledgement,
not an authentication. Authentication is shell access to the host. Give that
only to someone you would trust to type into the agent's terminal, because
that is the power this inbox stands in for.

## Troubleshooting

- **`operator-say: install root ... does not exist`.** You ran it on the host
  without `--home`, or as a user whose `~/.behalfbot` is not the install. Use
  the `docker exec` form.
- **Queued but no acknowledgement after 20 minutes.** Run the gather in the
  container: `docker exec <agent container> /app/customer/state/chassis-root/scripts/gather-operator-inbox.sh`.
  An `error` says what is wrong with the inbox. If it lists the message, read
  the day's dispatcher log under `logs/scheduled/` for `operator-inbox`. A
  `CAPPED` or `DEDUPED` line means a cap or the 2h retry window is holding it.
  The heartbeat block may also be missing from the install's `HEARTBEATS.md`,
  because the template only seeds new installs.
- **The agent replied that it cannot write to the inbox.** Correct: it should
  never try. Read what it was asked to do, and by whom.
