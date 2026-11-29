"""The comparison of run_onesit.py with the product's collection rule of 29 Nov 2026: the first check remembered, then
the windows taken at a pace.

On 29 Nov the owner's first enrolment with half of it from ordinary use accepted him the same evening (one passkey
request in 60 checks) and turned him down the next morning (three in eight): its four samples of ordinary use came from
about a minute and a half of continuous movement, and his next morning's movement had longer, faster steps and more
small ones than that minute held. So ca-service (lib/mouse.js collectUse) now takes the windows of ordinary use at a
pace: of each check after the first (which is only remembered), the windows not seen before, of which the newest are
taken as a bucket allows, 20 at most at once, filling with one sample's worth (55) in three minutes; a window not taken
when it came is never taken. Four samples then cover at least about twelve minutes of ordinary use.

This runs run_onesit.py unchanged except that U_d and PU_d take their windows by that rule, the checks' own times
(checked_at) driving the bucket, to see whether the comparison's answer still holds with it. A check of the product's
change, not a new pre-registered test. services/ca-service/scripts/replay_enrol_use.js feeds the same checks through
the product code; the PU thresholds of both must be equal.

Result of 29 Nov (valid): artifacts/phase7/onesit_pace_result.* (440 windows: only 24 Nov gives U at this pace) and
onesit_pace_pu_result.* (PU_ONLY=1): PU_2026-11-23 threshold 0.3953, 0 passkey requests in 11.5 min of his other days
against M's 6; PU_2026-11-24 0.3923, 0 against M's 4; 87.4-88.1% of the SapiMouse impostors caught; both acceptable.
22 Nov does not give four samples at this pace. The thresholds equal the product's (replay_enrol_use.js) to the digit.

Same inputs and outputs as run_onesit.py (aggregates only), e.g.:
    docker run --rm -m 6g -v <repo>:/repo:ro -v <private dir>:/data:ro -v <out dir>:/out -w /repo continuum/model-api:local \
        python /repo/services/model-api/analysis/phase7/run_onesit_pace.py --old /data/owner_mouse_2026-11-24.json \
        --new /data/owner_mouse_2026-11-25.json --today /data/owner_mouse_2026-11-27.json --out /out
"""
import calendar
import math
import os
import sys
import time

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import run_onesit as O  # noqa: E402

PACE_MIN, BURST, SAMPLE = 3.0, 20, 55


def ms_of(checked_at):
    """'YYYY-MM-DD HH:MM:SS' in UTC, as the export writes it, in milliseconds."""
    return calendar.timegm(time.strptime(str(checked_at)[:19], "%Y-%m-%d %H:%M:%S")) * 1000


def paced(checks, limit):
    """The first `limit` windows the product's collection takes from these checks, in time order."""
    if not checks:
        return None, 0
    seen = {np.asarray(w, np.float32).tobytes() for w in checks[0]["windows"]}
    per_ms = SAMPLE / (PACE_MIN * 60000.0)
    tokens, last, out = None, None, []
    for n, c in enumerate(checks[1:], 2):
        novel = []
        for w in c["windows"]:
            k = np.asarray(w, np.float32).tobytes()
            if k in seen:
                continue
            seen.add(k)
            novel.append(np.asarray(w, np.float32))
        if not novel:
            continue
        t = ms_of(c["checked_at"])
        if tokens is None:
            tokens, last = float(BURST), t
        tokens = min(float(BURST), tokens + max(0, t - last) * per_ms)
        allow = min(len(novel), int(math.floor(tokens)))
        tokens -= allow
        last = t
        for x in novel[len(novel) - allow:]:
            out.append(x)
            if len(out) == limit:
                return np.stack(out), n
    return None, len(checks)


if __name__ == "__main__":
    O.first_distinct = paced
    # PU_ONLY=1: the arms of ordinary use take 220 windows, not 440, so a day that gives the four samples of PU at this
    # pace but not the eight of U is measured too; its U_d rows are then four-sample arms, not the comparison's U, and
    # only the PU_d rows are read.
    if os.environ.get("PU_ONLY") == "1":
        O.ENROL_WINDOWS = 4 * SAMPLE
    O.main()
