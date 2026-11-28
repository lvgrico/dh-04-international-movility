# Evidence — QS-03 SIS recovery time (Evaluation 3 limitation L-7)

| Field | Value |
|---|---|
| What | QS-03: after a SIS outage, a submission left `PENDING_VALIDATION` is validated automatically within **60 s** of the SIS coming back. Also checks that the separate worker process sees the outage (shared simulator state, L-8). |
| Version | commit `d55fee5` |
| Environment | Node v24.15.0 · PostgreSQL 16.16 (Debian 16.16-1.pgdg13+1) · win32 10.0.26300 · API and worker as **separate processes** · SIS and notification gateway **simulated** · synthetic seed (`stu-0001`, `OPP-2027-02`) |
| Execution | `RESPONSABLE="Laura González" SIS_TRIALS=20 npm run measure:sis` · 2026-11-28T07:27:47.305Z · Laura González |
| Result | **PASS** — 20 trials · min 490 ms · median 2453 ms · p95 3572 ms · max 5737 ms (target ≤ 60000 ms) |

How a trial works: the SIS simulator is switched to `down` through the API; a new application is submitted (`PENDING_VALIDATION`); the outage lasts 2–6 s (random, so worker ticks are not aligned) and the check must still be pending at its end; then the SIS is switched back to `ok` (t0) and the status is polled every 100 ms until the eligibility is no longer pending (t1). Recovery = t1 − t0, so values carry ±100 ms of polling error.

Why the times are small: the worker runs every 2 s (`src/application/worker-loop.ts`) and a failed check is retried 5 s after each failed attempt (`RETRY_SECONDS` in `src/application/eligibility-service.ts`), so the expected worst case is about 7 s. The Evaluation 2 design proposed a 5/10/20/30 s backoff; the implemented fixed 5 s interval is a documented divergence.

Limits: one machine, simulated SIS, no load. This measures the retry schedule, not the latency of a real SIS.

| Trial | Outage (ms) | Recovery (ms) | Result |
|---|---|---|---|
| 1 | 5980 | 5737 | OK |
| 2 | 3049 | 2972 | OK |
| 3 | 5246 | 615 | OK |
| 4 | 4164 | 1764 | OK |
| 5 | 4524 | 1380 | OK |
| 6 | 4988 | 946 | OK |
| 7 | 2334 | 3572 | OK |
| 8 | 5142 | 900 | OK |
| 9 | 5410 | 490 | OK |
| 10 | 3437 | 2513 | OK |
| 11 | 3007 | 2961 | OK |
| 12 | 3529 | 2453 | OK |
| 13 | 3270 | 2774 | OK |
| 14 | 2828 | 3113 | OK |
| 15 | 3140 | 2699 | OK |
| 16 | 3852 | 2195 | OK |
| 17 | 4969 | 948 | OK |
| 18 | 2913 | 3036 | OK |
| 19 | 3466 | 2495 | OK |
| 20 | 3771 | 2107 | OK |
