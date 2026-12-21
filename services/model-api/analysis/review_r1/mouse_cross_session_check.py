"""Review round 1, comment 4 (descriptive, read-only): no test window of a SapiMouse evaluation person equals any of their
enrolment windows.

    python services/model-api/analysis/review_r1/mouse_cross_session_check.py   # artifacts/review_r1/mouse_cross_session_check.json / .txt

The windows are loaded exactly as the evaluation loads them (sm_common.Windows: windows of 50 steps, a new one every ten
steps, the deployed step filter) for the 40 people outside the network's training, the development group and the group
set aside. For each person it counts the one-minute (test) windows identical to a three-minute (enrolment) window, and,
as a stricter test of shared movement, the runs of 10 consecutive steps found in both sessions. It backs the sentence of
paper Section 3-6 that a direct comparison of all the windows found none in common.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.normpath(os.path.join(HERE, "..", "sm_split")))
import sm_common as S  # noqa: E402

OUT = os.path.join(S.ROOT, "artifacts", "review_r1")


def runs10(windows):
    """Every run of 10 consecutive steps, at every offset inside every window."""
    return {w[i:i + 10].tobytes() for w in windows for i in range(0, len(w) - 9)}


def main():
    j = json.load(open(S.SPLIT_J))
    people = sorted(set(j["development"]) | set(j["lockbox"]), key=lambda u: int(u[4:]))
    if len(people) != 40 or set(people) & set(j["baseTraining"]):
        raise SystemExit("expected the 40 people outside the network's training")
    W = S.Windows("review R1 cross-session check")
    per, tot_w, tot_r = {}, 0, 0
    for u in people:
        enrol, test = W.get(u, "long"), W.get(u, "short")
        if len(enrol) == 0 or len(test) == 0:
            per[u] = {"enrolWindows": int(len(enrol)), "testWindows": int(len(test)),
                      "identicalWindows": None, "identicalRuns10": None}
            continue
        seen = {w.tobytes() for w in enrol}
        same_w = int(sum(w.tobytes() in seen for w in test))
        same_r = len(runs10(enrol) & runs10(test))
        per[u] = {"enrolWindows": int(len(enrol)), "testWindows": int(len(test)),
                  "identicalWindows": same_w, "identicalRuns10": same_r}
        tot_w += same_w
        tot_r += same_r
    missing = [u for u, r in per.items() if r["identicalWindows"] is None]
    res = {"people": len(people), "groups": {"development": len(j["development"]), "setAside": len(j["lockbox"])},
           "identicalWindowsTotal": tot_w, "identicalRuns10Total": tot_r,
           "peopleWithIdenticalRuns10": [u for u, r in per.items() if r["identicalRuns10"]],
           "peopleWithAMissingSession": missing, "perPerson": per}
    S.write_json(os.path.join(OUT, "mouse_cross_session_check.json"), res)
    lines = ["REVIEW R1, comment 4: enrolment (3-minute) against test (1-minute) windows, 40 people outside the network's training",
             f"  identical windows across the two sessions: {tot_w}",
             f"  identical runs of 10 consecutive steps: {tot_r} ({', '.join(res['peopleWithIdenticalRuns10']) or 'none'})",
             f"  people with a missing session: {', '.join(missing) or 'none'}"]
    txt = "\n".join(lines)
    open(os.path.join(OUT, "mouse_cross_session_check.txt"), "w", encoding="utf-8").write(txt + "\n")
    print(txt)


if __name__ == "__main__":
    main()
