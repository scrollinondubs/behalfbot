# Disk space

The `disk-space` check found the root filesystem over 85% full. On a
single-disk box that one filesystem holds the docker images, Postgres,
Vaultwarden and every other service's data. When it fills, the database stops
accepting writes and the next chassis update cannot build its image
(2026-12-01: a 38 GB box with 4.7 GB free could not take a 3.2 GB base plus
2 GB of install layers).

You receive the gather output as JSON:

```json
{"count": 1, "issues": ["disk_91pct"], "disk_pct": 91, "disk_free_gb": 3.4,
 "disk_path": "/", "level": "warn" | "critical"}
```

`level` is `critical` at 95% and above.

`$CHASSIS_ROOT` below is the chassis tree: `state/chassis-root` inside the
container, `$CHASSIS_HOME/chassis` on a host-side install.

## What to do

1. **Find what is using the space.** Diagnosis needs no approval:
   - `docker system df` (images, containers, build cache, volumes)
   - `docker image ls --format '{{.Repository}}:{{.Tag}} {{.Size}}' | grep -- '-prev-'`
     (rollback images left by earlier image updates)
   - `du -xsh "$CUSTOMER_HOME"/* 2>/dev/null | sort -h | tail` (logs, backups, data)
2. **Post one message to your primary channel** with the level, the percent,
   the free GB, and the two or three biggest consumers you found. Post with
   `bash "$CHASSIS_ROOT/scripts/alert-post.sh" dm @<file-with-the-message>`,
   which honours `CHASSIS_ALERT_TRANSPORT`. If that fails, fall back to the
   discord MCP `reply` tool to `DISCORD_PRIMARY_CHANNEL_ID`.
3. **Propose the fix; do not delete anything yourself.** Removing images,
   volumes, logs or backups is the operator's call. Usual fixes, cheapest first:
   - Build cache: `docker builder prune -af` (safe, rebuilds as needed).
   - Old rollback images on a baked install: the operator runs
     `baked-image-update.sh --context <image dir> --prune-rollbacks --check`
     on the host, as the install user. It keeps the running image as the one
     rollback, clears older rollbacks, unused bases and build cache, and
     reports the free space; it does not build.
   - Old logs and local backups under `$CUSTOMER_HOME`.
   - If the box is under 80 GB, it is below the floor for a baked install.
     Say so and recommend growing the disk or attaching a volume for docker
     (`docs/installer-homework.md`, Machine).
4. At `critical`, tag your principal in the message: a full disk takes the
   database down with it.
