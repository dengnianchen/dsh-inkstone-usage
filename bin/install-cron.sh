#!/bin/sh
# Install (or refresh) the crontab entry that drives dsh-inkstone-usage.
#
#   bin/install-cron.sh            # every minute (recommended), current DSH_HOME
#   bin/install-cron.sh 5          # every 5 minutes; every run is then a full sync
#   bin/install-cron.sh 2          # every 2 minutes
#   bin/install-cron.sh --remove   # drop the entry
#   bin/install-cron.sh --print    # show the line without touching crontab
#
# Why cron: with the Host's own timers, every running DSH instance polls on its
# own schedule against the same mirror — N instances mean N times the requests,
# duplicated appends, and two processes overwriting state.json. Cron gives the
# machine exactly one writer, so any number of instances just read.
#
# The entry is idempotent: re-running replaces the previous line instead of
# stacking another one.

set -eu

# One minute is the default on purpose: sync.mjs picks incremental unless the last
# full sync is older than the summary cadence, so only this cadence reproduces the
# intended "cheap every minute, full every five" rhythm. At 5 minutes every run is
# a full sync — correct, just more requests and a coarser balance refresh.
INTERVAL_MINUTES=1
ACTION=install

for arg in "$@"; do
  case "$arg" in
    --remove) ACTION=remove ;;
    --print) ACTION=print ;;
    ''|*[!0-9]*) echo "未知参数：$arg" >&2; exit 2 ;;
    *) INTERVAL_MINUTES="$arg" ;;
  esac
done

case "$INTERVAL_MINUTES" in
  ''|*[!0-9]*) echo "间隔必须是分钟数：$INTERVAL_MINUTES" >&2; exit 2 ;;
esac
if [ "$INTERVAL_MINUTES" -lt 1 ] || [ "$INTERVAL_MINUTES" -gt 60 ]; then
  echo "间隔需在 1–60 分钟之间" >&2
  exit 2
fi

# Resolve this script's real location (the plugin may be a symlinked install).
SELF=$(readlink -f "$0")
BIN_DIR=$(dirname "$SELF")
SCRIPT="$BIN_DIR/sync.mjs"
if [ ! -f "$SCRIPT" ]; then
  echo "找不到 $SCRIPT" >&2
  exit 1
fi

NODE_BIN=$(command -v node || true)
if [ -z "$NODE_BIN" ]; then
  echo "PATH 里找不到 node，请在 cron 能访问的路径下安装 Node" >&2
  exit 1
fi

DSH_HOME_DIR=${DSH_HOME:-$HOME/.dsh}
LOG_DIR="$DSH_HOME_DIR/inkstone-usage"
MARKER="dsh-inkstone-usage"

LINE="*/$INTERVAL_MINUTES * * * * DSH_HOME=$DSH_HOME_DIR $NODE_BIN $SCRIPT --quiet >> $LOG_DIR/sync.log 2>&1  # $MARKER"

case "$ACTION" in
  print)
    echo "$LINE"
    exit 0
    ;;
esac

command -v crontab >/dev/null 2>&1 || {
  echo "这台机器没有 crontab 命令，请改用 systemd timer 或手动调度：" >&2
  echo "  $LINE" >&2
  exit 1
}

mkdir -p "$LOG_DIR"

# Read the current table, drop any previous entry of ours, then append (or not).
CURRENT=$(crontab -l 2>/dev/null || true)
KEPT=$(printf '%s\n' "$CURRENT" | grep -v "$MARKER" || true)

if [ "$ACTION" = remove ]; then
  printf '%s\n' "$KEPT" | sed '/^$/d' | crontab -
  echo "已移除 $MARKER 的 cron 条目"
  exit 0
fi

{
  printf '%s\n' "$KEPT" | sed '/^$/d'
  printf '%s\n' "$LINE"
} | sed '/^$/d' | crontab -

echo "已安装（每 $INTERVAL_MINUTES 分钟）："
echo "  $LINE"
echo
echo "先手工跑一次确认能通过："
echo "  DSH_HOME=$DSH_HOME_DIR $NODE_BIN $SCRIPT"