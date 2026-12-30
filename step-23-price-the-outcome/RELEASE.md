# The release plan

> **Draft by Claude, not yet confirmed by me.** The numbers in this file are Claude's working defaults, not yet decided by me. They are in `RULES` in `evals/src/release.ts` and in `evals/target.json`.

A release changes what the worker is: its models, instructions, limits, tools or open hosts. All of it is in the files of `agent/`. A release never changes code: the four Workers are deployed on their own, before it. It never changes a memory either: that has versions of its own (`ARCHITECTURE.md`, "What the worker remembers"), and every company reads its own newest one, canary or not. So don't publish a memory while a canary runs, or the comparison shows both changes at once.

## The steps

Run each in `evals/`.

| Step | Command | What stops it |
| --- | --- | --- |
| 1. Review | Commit the files in `agent/` | A prompt, `agent.yaml`, `models.yaml`, `environment.yaml`, `policies.yaml` or `prices.json` that is not the committed file. A prompt that its changelog does not name |
| 2. Check | `npm run release -- --check` | A golden case that no person has confirmed. A failed suite of `connector/`, `actions/`, `agent/` or `portal/`, where the cross-tenant tests are. A golden or injection result below `target.json` |
| 3. Canary | `npm run release -- --canary org_karachi_foods` | Everything in 1 and 2, a company that is not enrolled, a change on the host that the lock file does not know, another canary, or no "yes" |
| 4. Drill | `npm run release -- --drill` | One of the six faults that the system does not survive at the canary's company. See [The drill](#the-drill) |
| 5. Compare | `npm run release -- --compare` | Nothing. It only reads |
| 6. All | `npm run release -- --all` | No passed drill of exactly these files at the canary, less than 7 days, no finished run or no closed invoice at the canary, a worse number without a written reason, or no "yes" |

A passed check counts for one day, and only for exactly the same files. Step 3 runs it again when it does not count any more.

## The drill

`--drill` causes each fault of [RUNBOOK.md](RUNBOOK.md) on purpose at the canary's company, while the other company works, and then compares the case record, the ledger, the outbox and what accounting booked.

- **It runs on this computer, also when the canary is on a deployed host.** A production build refuses `FAULTS`, so faults can never be caused there. What is drilled is the same files.
- The four parts must run here with `FAULTS=http://localhost:8793`, and `npm run apply` must have given this computer's host the files. RUNBOOK.md has the commands. It **replaces the local database** before each round.
- It counts for `--all` only while no file has changed, and only at a company of the canary.
- A stand-in may answer as the model. The drill tests the system around the model, and says nothing about accuracy.

## What is compared

Since the canary began, its companies beside all the others:

| Number | Worse when |
| --- | --- |
| Cost for each closed invoice | More than 20% above the others |
| Runs whose triage was handed over | More than 5 points below |
| Documents without a verdict | More than 5 points above |
| Matches that a manager rejected | More than 5 points above |

A live run has no right answer to compare with, so these are signs of accuracy, not accuracy itself. Only the golden set measures that. Two companies also have different suppliers. That is why a person may accept a worse number with `--accept "the reason"`. The reason is kept in the release log. No reason helps a canary that has shown nothing.

## Going back

```text
npm run rollback
```

It asks nothing and measures nothing.

- **With a canary on,** its companies run again what everybody else runs.
- **Without one,** every company runs the last release again, and its lock file is back.
- A session that has begun ends on the version it began with.
- Then take the change back in git too. Otherwise the next release brings it again.

Go back at once, without a comparison, after one of these: a wrong payment or credit that reached a manager, another company's data anywhere, injected text that changed something, or a cost for each closed invoice that is twice as high.

## What is kept

| File | What it holds |
| --- | --- |
| `agent/agent.lock.json` | The versions that are live, and the canary's. Commit it after each step |
| `agent/agent.previous.lock.json` | The release before, for a rollback. Commit it too |
| `release-log.md` | One line for each canary, release and rollback, with the reason for each accepted number |

The host on this computer has `.local` files of its own, which git ignores.

## A rehearsal

`--rehearsal` tries the whole path on this computer's own host. A stand-in answers the eval, the files may be uncommitted, and nobody waits a week. It refuses a deployed host, and its check never counts for a real release.

## Limits

- One company as a canary is a small sample, and one week has few invoices.
- `--check` runs a whole eval with real models. On Groq's free plan it needs more requests than one day has, so use `--resume` and `--pause 20` over several days, or a paid key.
- The person who starts a release can also change the rules in `RULES`. Git shows it.
