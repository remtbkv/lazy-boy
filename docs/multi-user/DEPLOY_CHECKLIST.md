# Deploy checklist: converge/final over production (lane 71718, Dec 19)

Copied from lane 71718's out/DEPLOY_CHECKLIST.md (lane 72738, Dec 24); only step 10 changed, for finding 71763-1.

Production is `origin/main` 2bc26885. converge/final was **0b7af09c** when this was written. Every step below ran in
lane 71718's simulated rehearsal (local files, scripted Spotify and Turso; REPORT.md), apart from the ones marked
*not rehearsed*. Run them on the Mac in your own terminal. `.env.local` is the shared checkout's
(`/Users/remtbkv/projects/lazyboy/.env.local`); a worktree has none, so the commands name it by full path.

## What converge/final needs that production lacks

| kind | item | action |
|---|---|---|
| env vars | none. `src/` reads the same `process.env` names on both commits (lane 71718's diff was empty both ways). `.env.example` adds documentation for `TURSO_PLATFORM_TOKEN` and `TURSO_ORG`, which production already reads (out/u3_env_example_diff.txt) | nothing to add. `SIGNUPS` is changed below for the first hour only |
| Vercel settings | `vercel.json`, `next.config.*` and middleware are unchanged (out/u3_deploy_diff.txt). One new route: `src/app/api/search/h/[segment]/route.ts` | nothing |
| app database | `src/lib/app-schema.ts` is unchanged; `APP_SCHEMA_VERSION` is the same | nothing |
| telemetry store | the same five tables (`api_log`, `client_metrics`, `usage_ledger`, `cpu_meter`, `budget_days`) | nothing |
| user databases | `USER_SCHEMA_VERSION` goes 1 → 3, and `min_reader` stays 1. Step 2 adds `plays.listened_ms` and `idx_plays_listened_null`. Step 3 adds `idx_plays_catalog`. Both are additive, and each database gets them on its first open by the new build, so production's code still opens a migrated database (rehearsed: stage F) | R3 below does step 2 for your database ahead of time; friends' databases migrate on their own |
| new scripts | `scripts/fill-listened-ms.mjs` (R3), `scripts/provision-store.mjs` (a new, empty database only; not part of this deploy), `scripts/fixture-history.mjs` (tests) | R3 only |
| Turso | no new database and no group change | nothing |
| Zenbook | `ops/zenbook-meter/meter-proxy.mjs` hardens the telemetry fence, which only blocks more statements; converge's own tests say no db.ts statement changes verdict. `lazyboy-readmeter.service` changes only its Description line | optional, after the deploy; not a gate |

## Before the deploy

1. **Check the line you are about to ship.** Both must exit 0:

   ```
   git -C /Users/remtbkv/projects/lazyboy fetch origin
   git -C /Users/remtbkv/projects/lazyboy merge-base --is-ancestor origin/main converge/final; echo $?
   git -C /Users/remtbkv/projects/lazyboy merge-base --is-ancestor main converge/final; echo $?
   git -C /Users/remtbkv/projects/lazyboy log -1 --format=%H converge/final
   ```
   Note the hash the last line prints; step 9 checks it. If `main` is not an ancestor, a lane landed on main after
   the converge, and converge/final needs that merge first.

2. **Tell any friend who already has access** that the app pauses for about an hour, and that they may see the sign-in
   page during it. In the rehearsal the friend's session survived and they had nothing to redo, but if they try to
   sign in during the hour they read "This Spotify account has no place on Lazy Boy yet. Ask Rem for one with the
   request form at /join." (For Rem, item 1 in REPORT.md).

3. **List unclaimed invites** (lane 71604's advice; with 0b7af09c's fix, re-approving one is now safe):
   `node --env-file=/Users/remtbkv/projects/lazyboy/.env.local /Users/remtbkv/projects/lazyboy/scripts/invite.mjs --list`
   (from production's checkout, as today).

4. **R1, restore point.** Write down the UTC time (`date -u`) as Turso's point-in-time mark. Then take a dump with the
   backup job and read its log, as ops/zenbook-backup/README.md:99 says:

   ```
   date -u
   ssh ubuntu systemctl --user start lazyboy-backup.service
   ssh ubuntu tail -10 ~/lazyboy-backup/backup.log
   ```

5. **R2, the 122-play replay**: only if it has not run yet. Run it from production's checkout, before R3:
   `node --env-file=/Users/remtbkv/projects/lazyboy/.env.local scripts/backfill-from-backstop.mjs <backstop.jsonl> --user <OWNER_UID>`
   *(not rehearsed here; lane 71491's runbook).*

6. **A checkout of converge/final for the scripts:**

   ```
   git -C /Users/remtbkv/projects/lazyboy worktree add /Users/remtbkv/projects/lazyboy-wt/deploy converge/final
   ( cd /Users/remtbkv/projects/lazyboy-wt/deploy && npm ci )
   ```

7. **R3, P2's fill on your database** (rehearsed: out/b2, out/b3, out/b3b):

   ```
   ( cd /Users/remtbkv/projects/lazyboy-wt/deploy && node --env-file=/Users/remtbkv/projects/lazyboy/.env.local scripts/fill-listened-ms.mjs --user <OWNER_UID> --dry-run )
   ( cd /Users/remtbkv/projects/lazyboy-wt/deploy && node --env-file=/Users/remtbkv/projects/lazyboy/.env.local scripts/fill-listened-ms.mjs --user <OWNER_UID> )
   ```
   Expect `dry run: would fill <n>, unchanged 0; nothing written`, then `filled <n>, unchanged 0` and
   `alltime_dirty set`. A second run prints `filled 0, unchanged <n>`. A verify-derived run now can read
   `alltime_stats FAIL` with stored plays a few under recomputed (rehearsal: 613 against 616). That is production's
   10-minute recompute gate, and the deploy's first recompute repairs it (step 10).

## The deploy

8. **First hour under SIGNUPS=owner.** If Production's `SIGNUPS` is `invite`, change it to `owner` in the Vercel
   project's Production environment variables before the push, so the deploy builds with it. If it is already
   `owner` (production's state on Dec 18), leave it. *(The variable change itself was not rehearsed; the app's
   behavior under each value was.)*

9. **Ship.** Fast-forward `main` to converge/final and push. In the shared checkout, on `main`, with nothing of
   yours dirty:

   ```
   git -C /Users/remtbkv/projects/lazyboy merge --ff-only converge/final
   git -C /Users/remtbkv/projects/lazyboy push origin main
   ```
   When Vercel has built it, `curl -s https://lazy-spotify.vercel.app/api/build` must answer the hash from step 1.

## After the deploy

10. **R5, after your first harvest since the deploy** (rehearsed: out/d1_R5_verify_after_first_hour.txt, every line OK).
    The stored totals are recomputed only inside a harvest, so one sync tick is not enough (finding 71763-1). Play
    music past at least one song change after the deploy, then open `/home` on any device and wait one minute: the
    tab's load sync harvests. With music playing and no tab open, the change waits for the batch harvest 20 minutes
    after the last harvest (src/lib/harvest-policy.ts `UNWATCHED_BATCH_MS`), so wait 22 minutes after the deploy (lane
    71763's rehearsal: 18 minutes, its out/rb-sD1-notab.log). If nothing has played since the last harvest, opening
    `/home` does not harvest; the next one is the backstop, 2 hours after the last (src/lib/sync/tick.ts). Then:
    `( cd /Users/remtbkv/projects/lazyboy-wt/deploy && node --env-file=/Users/remtbkv/projects/lazyboy/.env.local scripts/verify-derived.mjs --user <OWNER_UID> )`
    Every line must be OK, with exit 0. On `listened_ms FAIL`, run step 7's second command again, wait one tick, and
    verify again.

11. **Your Home on the phone**: `/home` loads, the history and the all-time card show, and a search works. In the
    rehearsal every month segment matched the single history body and the totals equaled the chain walk (out/sD-conv.log).

12. **After the hour: SIGNUPS back to invite.** Change Production's `SIGNUPS` to `invite`, then redeploy the current
    production deployment with the command docs/quota-forensic/BRIDGE.md:499 uses:
    `cd ~/projects/lazyboy && vercel redeploy "$(vercel ls lazy-boy --prod --json 2>/dev/null | head -1)" --prod`.
    Within a few minutes the tick captures the friend's plays from the hour. In the rehearsal all 20 plays from the
    hour came back and 0 were missing. Spotify's recently-played holds 50, so this holds while the hour stays under
    50 songs. Their old session opened Home again (out/sE-conv.log).

13. **Approvals from converge/final from now on** (rehearsed: out/sE-conv.log):
    `( cd /Users/remtbkv/projects/lazyboy-wt/deploy && node --env-file=/Users/remtbkv/projects/lazyboy/.env.local scripts/invite.mjs --list )`, then
    `( cd /Users/remtbkv/projects/lazyboy-wt/deploy && node --env-file=/Users/remtbkv/projects/lazyboy/.env.local scripts/invite.mjs --approve <request id> )`.

14. When done with the scripts: `git -C /Users/remtbkv/projects/lazyboy worktree remove /Users/remtbkv/projects/lazyboy-wt/deploy`.

## If you have to roll back

15. Revert to production's build (`git revert` of the range on main and a push, or Vercel's Instant Rollback as a
    stopgap only, as lane 71491's runbook says). Production's code ran on the migrated databases in the rehearsal:
    it ticked, captured, and served Rem's and a friend's Home and search (out/sF-prod.log). During the rollback,
    verify-derived reads FAIL (stale totals, pending `listened_ms`); that is expected (out/f1_*).

16. Rolling forward again (lane 71491's runbook): move `HISTORY_SEGMENT_SHAPE` in src/lib/search-shape.ts to a token
    never used before, deploy, wait one tick, and repeat step 10. Your database is repaired by the first landed play.
    A friend's database is repaired only by that friend's next landed play, and their all-time card can be a few
    plays short until then (finding 71718-1; out/sG-conv.log, out/sG2-conv.log). *(The shape move was not rehearsed.)*

If restoring from R1's point in time instead, follow PLAN §12.5 (lane 71491's runbook, last bullet).
