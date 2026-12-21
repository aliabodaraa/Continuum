#!/bin/sh
# Amendment 1: run_ft.py in a fresh process after every 25 owners. The log of each process is appended to ft_run.log.
cd /app
LOG=artifacts/review_r1/ft_run.log
touch $LOG
n=$(ls artifacts/review_r1/ft_part_[0-9]*.log 2>/dev/null | wc -l)
while ! grep -q '^DONE' $LOG; do
  n=$((n+1)); PART=artifacts/review_r1/ft_part_$n.log; : > $PART
  python services/model-api/analysis/review_r1/run_ft.py --threads 4 > $PART 2>&1 &
  PID=$!
  while kill -0 $PID 2>/dev/null; do
    [ "$(grep -c ' owner ' $PART)" -ge 25 ] && kill -9 $PID
    sleep 1
  done
  wait $PID; CODE=$?
  echo "# process $n, exit $CODE, $(date -u +%H:%M:%S)" >> $LOG; cat $PART >> $LOG
  DONE_N=$(grep -c ' owner ' $PART)
  if [ "$DONE_N" -eq 0 ] && ! grep -q '^DONE' $PART; then echo "STOPPED: no owner finished" >> $LOG; exit 1; fi
done
echo "ALL DONE $(date -u +%H:%M:%S)" >> $LOG
