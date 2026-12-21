#!/bin/sh
# Stop the timing run between two owners: wait until the owner in training is finished and saved, then stop the container.
#   sh stop_after_owner.sh <container> [dry]        # dry = only report when it would stop
cd "$(dirname "$0")" || exit 1
count() { cat ft_part_[0-9]*.log 2>/dev/null | grep -c ' owner '; }
START=$(count)
echo "finished so far in this run: $START, waiting for the owner in training"
while [ "$(count)" -le "$START" ]; do
  if [ "$(docker inspect -f '{{.State.Running}}' "$1")" != "true" ]; then echo "the container has already ended"; exit 0; fi
  sleep 1
done
if [ "$2" = "dry" ]; then echo "dry run: would stop here"; else docker stop -t 0 "$1" >/dev/null && echo "stopped $(date +%H:%M:%S)"; fi
cat ft_part_[0-9]*.log | grep ' owner ' | tail -1
for s in 130 all; do for a in SCRATCH FULL FROZEN; do printf '%s %s %s\n' "$s" "$a" "$(ls ft/parts/$s/$a 2>/dev/null | wc -l)"; done; done
