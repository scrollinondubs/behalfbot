#!/usr/bin/env bash
# Tests usage-limit-watch.sh and owner-notice.sh against a real tmux session
# running a fake Claude screen. `claude` and `docker` are stubs, and Discord is
# a local server. The menu text is copied from a real stuck install.
set -uo pipefail
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
export TMUX_TMPDIR="$T" HOME="$T/home" CUSTOMER_HOME="$T/cust" USAGE_LIMIT_SETTLE=1
unset TMUX ANTHROPIC_API_KEY DISCORD_BOT_TOKEN INSTALLER_DISCORD_USER_ID CHASSIS_ALERT_TRANSPORT BRIEFINGS_WEBHOOK_URL CHASSIS_HOME
mkdir -p "$T/bin" "$HOME" "$CUSTOMER_HOME"
export T PATH="$T/bin:$PATH"
SERVER_PID=""
cleanup() { tmux kill-server 2>/dev/null; [[ -n "$SERVER_PID" ]] && kill "$SERVER_PID" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT

PASS=0 FAIL=0
check() { if eval "$2"; then PASS=$((PASS + 1)); echo "  ok   $1"; else FAIL=$((FAIL + 1)); echo "  FAIL $1"; fi; }

# --- stubs ---------------------------------------------------------------------
cat >"$T/bin/claude" <<'E'
#!/usr/bin/env bash
echo "key=${ANTHROPIC_API_KEY:-none} $*" >>"$T/probes"
# Like the real CLI: --tools swallows everything after it up to the next flag,
# so a question placed there never arrives.
question="" tools=""
for a in "$@"; do
    case "$a" in --tools) tools=1 ;; -*) tools="" ;; *) [[ -n "$tools" ]] || question="$a" ;; esac
done
[[ -n "$question" ]] || { echo "Error: no prompt given"; exit 1; }
[[ -e "$T/limit-over" ]] && { echo READY; exit 0; }
echo "You've hit your weekly limit · resets Dec 21, 11am (UTC)"
exit 1
E
cat >"$T/bin/docker" <<'E'
#!/usr/bin/env bash
# docker exec -i <container> cmd...
echo "$3" >>"$T/containers"
shift 3
exec "$@"
E
cat >"$T/screen.py" <<'E'
"""Fake Claude screen. Keys: Escape closes the menu. Every key is logged."""
import os, sys, termios, tty
T = os.environ["T"]
mode = sys.argv[1]
SPEND = "You've hit your monthly spend limit · your weekly limit resets 11am (UTC)"
def draw(menu):
    if mode.startswith("plain"):
        print("\033[2J\033[H← discord · tamara: Hi\r\n  ⎿  " + SPEND + "\r\n     /usage-credits to adjust your monthly spend limit.\r\n\r")
        if mode == "plain-quoted":
            print("● The screen says:\r\n  " + SPEND + "\r")
        else:
            print("● Automatic continue stopped after repeated usage limit hits · This task will not resume on its own\r")
        typed = "half a line" if mode == "plain-typing" else ""
        busy = " · esc to interrupt" if mode == "plain-busy" else ""
        print("────────\r\n❯\u00a0" + typed + "\r\n────────\r\n  ⏵⏵ bypass permissions on (shift+tab to cycle)" + busy + "\r", flush=True)
        return
    print("\033[2J\033[H", end="")
    print("← discord · tamara: Would I benefit from adding this?\r\n  ⎿  You've hit your weekly limit · resets Dec 21, 11am (UTC) · out of usage credits\r\n\r\n❯ /rate-limit-options\r\n")
    if mode == "quoted":
        print("● The menu says: 1. Stop and wait for limit to reset. Enter to confirm · Esc to cancel\r")
    if menu:
        print("  What do you want to do?\r\n\r\n  ❯ 1. Stop and wait for limit to reset\r\n    2. Wait here, then continue automatically at Dec 21, 11am\r\n    3. Add funds to continue with usage credits\r\n    4. Upgrade your plan\r\n\r\n  Enter to confirm · Esc to cancel\r", flush=True)
    else:
        busy = " · esc to interrupt" if mode == "queue" else ""
        print("────────\r\n❯ \r\n────────\r\n  ⏵⏵ bypass permissions on (shift+tab to cycle)" + busy + "\r", flush=True)
menu = mode != "quoted"
tty.setraw(0)
draw(menu)
while True:
    data = os.read(0, 1024)
    with open(f"{T}/keys", "ab") as f:
        f.write(data)
    if data == b"\x1b" and mode != "stuck":
        menu = False
        draw(menu)
E
cat >"$T/server.py" <<'E'
import http.server, json, os
T = os.environ["T"]
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if os.path.exists(f"{T}/dm-closed") and self.path.startswith("/channels"):
            self.send_response(403); self.end_headers(); return
        with open(f"{T}/posts", "a") as f:
            f.write(json.dumps([self.path, self.headers.get("Authorization"), body], ensure_ascii=False) + "\n")
        self.send_response(200); self.end_headers(); self.wfile.write(b'{"id": "777"}')
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
open(f"{T}/port", "w").write(str(s.server_port))
s.serve_forever()
E
chmod +x "$T/bin/"*
python3 "$T/server.py" & SERVER_PID=$!
for _ in $(seq 50); do [[ -s "$T/port" ]] && break; sleep 0.1; done
DISCORD_API_BASE="http://127.0.0.1:$(cat "$T/port")"
export DISCORD_API_BASE
TOKEN="tok-secret-value"
printf 'DISCORD_BOT_TOKEN=%s\nINSTALLER_DISCORD_USER_ID=826172884455653407\n' "$TOKEN" >"$CUSTOMER_HOME/.env"

screen() {
    tmux kill-session -t bot 2>/dev/null
    rm -f "$T"/{keys,probes,posts,containers,limit-over,dm-closed} "$CUSTOMER_HOME"/state/*
    tmux new-session -d -s bot -x 200 -y 50 "T='$T' python3 '$T/screen.py' $1"
    for _ in $(seq 50); do tmux capture-pane -p -t bot | grep -q 'cancel\|bypass' && return; sleep 0.1; done
}
watch() { bash "$SRC/usage-limit-watch.sh" bot "$@"; }
keys() { cat "$T/keys" 2>/dev/null; }
posts() { grep -c '/messages' "$T/posts" 2>/dev/null || true; }

echo "1. at the limit: tells the owner once, presses nothing"
screen menu
out="$(watch 2>&1)"; rc=$?
check "exits 10" '[[ $rc -eq 10 ]]'
check "no key pressed" '[[ -z "$(keys)" ]]'
check "owner DM opened for the installer" 'grep -q "\"/users/@me/channels\".*826172884455653407" "$T/posts"'
check "DM says why and when" 'grep "/channels/777/messages" "$T/posts" | grep -q "usage limit.*resets Dec 21, 11am (UTC)\. Your messages"'
watch >/dev/null 2>&1; watch >/dev/null 2>&1
check "only one notice over three runs" '[[ "$(posts)" == 1 ]]'
check "token never printed or logged" '! grep -rqF "$TOKEN" "$CUSTOMER_HOME/logs" && ! grep -qF "$TOKEN" <<<"$out"'
check "probe runs in safe mode" 'grep -q -- "--safe-mode" "$T/probes"'

echo "2. limit over, nothing queued: closes the menu and wakes the session"
touch "$T/limit-over"
ANTHROPIC_API_KEY=sk-test watch; rc=$?
check "exits 0" '[[ $rc -eq 0 ]]'
check "Escape first, then the nudge, then Enter" '[[ "$(keys | head -c1 | xxd -p)" == 1b ]] && keys | grep -q "usage limit is over" && [[ "$(keys | tail -c1 | xxd -p)" == 0d ]]'
check "probe did not use an API key" '! grep -q "key=sk-test" "$T/probes"'
check "menu is gone, next run does nothing" 'n=$(wc -l <"$T/probes"); watch && [[ $(wc -l <"$T/probes") -eq $n ]]'

echo "3. limit over with messages queued: Escape only"
screen queue; touch "$T/limit-over"; watch; rc=$?
check "exits 0 with only Escape pressed" '[[ $rc -eq 0 && "$(keys | xxd -p)" == 1b ]]'

echo "4. menu will not close: never types into it"
screen stuck; touch "$T/limit-over"; watch; rc=$?
check "exits 11 with only Escape pressed" '[[ $rc -eq 11 && "$(keys | xxd -p)" == 1b ]]'

echo "5. the same words quoted in chat are not a menu"
screen quoted; touch "$T/limit-over"; watch; rc=$?
check "exits 0, no probe, no keys" '[[ $rc -eq 0 && ! -e "$T/probes" && -z "$(keys)" ]]'

echo "6. --container runs the probe and the notice inside it"
screen menu; watch --container mybot; rc=$?
check "both went through docker exec" '[[ $rc -eq 10 && "$(sort "$T/containers" | uniq -c | xargs)" == "2 mybot" && "$(posts)" == 1 ]]'

echo "7. notice fallbacks"
screen menu; touch "$T/dm-closed"; watch; rc=$?
check "nothing gets through: exits 10, tries again next run" '[[ $rc -eq 10 && "$(posts)" == 0 ]] && grep -q "could NOT be told" "$CUSTOMER_HOME/logs/usage-limit-watch.log"'
echo "BRIEFINGS_WEBHOOK_URL=$DISCORD_API_BASE/hook/secret" >>"$CUSTOMER_HOME/.env"
out="$(bash "$SRC/owner-notice.sh" 'it'"'"'s "quoted" & Zoë' 2>&1)"
check "DM closed: webhook, text intact" 'grep -q "sent via webhook" <<<"$out" && grep "/hook/secret" "$T/posts" | grep -qF "it'"'"'s \\\"quoted\\\" & Zoë"'

echo "8. arguments and missing session"
bash "$SRC/usage-limit-watch.sh" 2>/dev/null; rc=$?
check "no arguments: exits 1" '[[ $rc -eq 1 ]]'
bash "$SRC/usage-limit-watch.sh" nosuch; rc=$?
check "missing session: exits 0" '[[ $rc -eq 0 ]]'

echo "9. turning it on for an older install"
printf '#!/bin/bash\ncd /tmp || exit 1\nif tmux has-session -t bot 2>/dev/null && true; then exit 0; fi\necho started >>"%s/started"\n' "$T" >"$HOME/bot-discord-up.sh"
sed -i.x 's/-t bot /-t bot-discord /' "$HOME/bot-discord-up.sh"; rm -f "$HOME"/*.x
export ALLOW_ROOT_FOR_TEST=1
out="$(bash "$SRC/enable-usage-limit-watch.sh" 2>&1)"; rc=$?
check "exits 0 and says so" '[[ $rc -eq 0 && "$out" == "bot-discord: on" ]]'
cp "$HOME/bot-discord-up.sh" "$T/once"; out="$(bash "$SRC/enable-usage-limit-watch.sh" 2>&1)"
check "second run changes nothing" '[[ "$out" == "bot-discord: already on" ]] && cmp -s "$T/once" "$HOME/bot-discord-up.sh"'
bash "$HOME/bot-discord-up.sh"
check "still starts a missing session" '[[ -e "$T/started" ]]'
screen menu; tmux rename-session -t bot bot-discord; rm -f "$T/started"
bash "$HOME/bot-discord-up.sh"
check "checks a running one, and does not start another" 'grep -qx bot-discord "$T/containers" && [[ ! -e "$T/started" ]]'
rm "$HOME"/bot-discord-up.sh*; bash "$SRC/enable-usage-limit-watch.sh" 2>/dev/null; rc=$?
check "wrong user: exits 1" '[[ $rc -eq 1 ]]'

echo "10. the limit without a menu (monthly spend limit)"
screen plain; watch; rc=$?
check "exits 10, presses nothing" '[[ $rc -eq 10 && -z "$(keys)" ]]'
check "DM names the spend limit and the reset" 'grep "/channels/777/messages" "$T/posts" | grep -q "resets 11am (UTC)\. Your messages.*raise your monthly spend limit"'
watch; check "only one notice" '[[ "$(posts)" == 1 ]]'
touch "$T/limit-over"; watch; rc=$?
check "limit over: wakes the session, no Escape" '[[ $rc -eq 0 ]] && keys | grep -q "usage limit is over" && ! keys | xxd -p | grep -q 1b && [[ "$(keys | tail -c1 | xxd -p)" == 0d ]]'
n="$(keys | wc -c)"; watch
check "still stuck right after: does not wake it again" '[[ "$(keys | wc -c)" -eq "$n" ]]'
for m in plain-quoted plain-typing plain-busy; do
    screen $m; touch "$T/limit-over"; watch; rc=$?
    check "$m: left alone" '[[ $rc -eq 0 && ! -e "$T/probes" && -z "$(keys)" ]]'
done

echo; echo "$PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
