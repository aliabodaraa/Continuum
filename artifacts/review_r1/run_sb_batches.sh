# Part C (PREREGISTRATION_R3.md) inside the container: run_sb_batches.sh <part> <of>
# A fresh process after every ten owners, for memory. Finished owners are skipped.
cd /app
LOG=artifacts/review_r1/sb_part_$1.log
TMP=/tmp/sb_$1.log
touch $LOG
while true; do
  python services/model-api/analysis/review_r1/run_sb.py --part $1 --of $2 --threads 4 --stop-after 10 > $TMP 2>&1
  CODE=$?
  grep -v 'tensorflow\|rebuild' $TMP >> $LOG
  if grep -q '^DONE' $TMP; then break; fi
  if ! grep -q '^PAUSE' $TMP; then echo "STOPPED: exit $CODE" >> $LOG; exit 1; fi
done
echo "ALL DONE $(date -u +%H:%M:%S)" >> $LOG
