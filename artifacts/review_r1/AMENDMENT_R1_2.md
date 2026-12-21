# Amendment 2 to PREREGISTRATION_R1.md, part A (17 Dec 2026, written before the run was resumed)

**Correction of amendment 1.** Amendment 1 blamed the growing memory for the slower trainings. The main cause was another one: the
laptop was unplugged at 11:30:48 local time (08:30:48 UTC, Windows Kernel-Power event 105) and ran on battery, at a lower
processor speed. The first two owners of the resumed run, in a fresh process with little memory in use, were as slow as the last
owners of the stopped one. The memory limit did stop the first run.

**Rule.** Times count only when taken on mains power. The run starts only with the charger connected, and if it is disconnected the
run stops and the owner in training is repeated. Amendment 1's fresh process after every 25 owners stays.

**Measurements.** The first 25 owners were timed on mains power, 10:32 to 11:03 local time, and are kept. Owners trained on battery after the
restart are in `ft/set_aside_battery/130/` and enter no result.

**Check so far.** The six trainings done twice gave the same number of epochs and identical scores, so only the times were affected.

**What had been seen.** The times in the logs. No AUC or other accuracy had been computed.
