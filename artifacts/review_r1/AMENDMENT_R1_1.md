# Amendment 1 to PREREGISTRATION_R1.md, part A (17 Dec 2026, written before the run was resumed)

**What happened.** The run was one long process. Its memory grew with every training, and at 08:55 UTC the container's 5 GB
limit stopped it while owner 60 of 99 at the 130-window size was training. Before that the growing memory had slowed the
trainings: building a model took 2.0 to 2.2 s over the first 40 owners and 8.3 s over owners 51 to 59, and the seconds per epoch
rose in all three arms. Times taken in that state measure the memory, not the method.

**Change.** A fresh process starts after every 25 owners, so every time is taken within the first 25 owners of a process. The
first 25 owners of the stopped run already meet this and are kept. Owners 26 to 60 are trained again; their first measurements are
kept in `ft/set_aside_memory/130/` and enter no result. A training cut off by a restart is repeated with its whole owner.
Nothing else changes: the script `run_ft.py`, the data, seeds, arms, order within an owner, limits, container (5 GB, 6 CPUs, 4
threads), analysis and reading rule are the frozen ones.

**What had been seen.** The run's log, with the times of the three arms, and the means of times and epochs over the first 23
owners. No AUC or other accuracy had been computed. The rule of 25 does not depend on which arm was faster.

**Check.** The seeds are fixed, so the owners trained twice must give the same epochs and scores both times.
