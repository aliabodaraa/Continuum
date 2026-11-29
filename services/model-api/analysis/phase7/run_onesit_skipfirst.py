"""The comparison of run_onesit.py with one change (29 Nov 2026): the arms built from ordinary use skip the day's first
check.

Since 29 Nov the product's collection from ordinary use only remembers the first check of a collection (ca-service
lib/mouse.js collectUse): that check carries the page's last 60 windows, movement from before the collection started,
and in the owner's first enrolment with the flow (28 Nov, the demo site with the browser extension) it carried the pad's
own last movement. So the product's samples of ordinary use begin after that check. This runs run_onesit.py unchanged
except that U_d and PU_d take the first 440 (220) distinct windows after the windows of the day's first check, to see
whether the comparison's answer still holds. It is a check of the product's change, not a new pre-registered test.

Same inputs and outputs as run_onesit.py (aggregates only), e.g.:
    docker run --rm -m 6g -v <repo>:/repo:ro -v <private dir>:/data:ro -v <out dir>:/out -w /repo continuum/model-api:local \
        python /repo/services/model-api/analysis/phase7/run_onesit_skipfirst.py --old /data/owner_mouse_2026-11-24.json \
        --new /data/owner_mouse_2026-11-25.json --today /data/owner_mouse_2026-11-27.json --out /out
Result of 29 Nov: artifacts/phase7/onesit_skipfirst_result.{json,txt} (valid; PU_2026-11-23 1 request in 11.5 min
against M's 6, PU_2026-11-24 none against M's 4; both acceptable).
"""
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import run_onesit as O  # noqa: E402


def first_distinct_after_first(checks, limit):
    """The first `limit` distinct windows of these checks in time order, the first check's windows left out."""
    if not checks:
        return None, 0
    seen = {np.asarray(w, np.float32).tobytes() for w in checks[0]["windows"]}
    out = []
    for n, c in enumerate(checks[1:], 2):
        for w in c["windows"]:
            k = np.asarray(w, np.float32).tobytes()
            if k in seen:
                continue
            seen.add(k)
            out.append(np.asarray(w, np.float32))
            if len(out) == limit:
                return np.stack(out), n
    return None, len(checks)


if __name__ == "__main__":
    O.first_distinct = first_distinct_after_first
    O.main()
