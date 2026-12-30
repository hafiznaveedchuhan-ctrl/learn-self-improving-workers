# Incidents: who does what, and what customers hear

> **Draft by Claude, not yet confirmed by me.** The severities and the times are Claude's working defaults, not yet decided by me. **The game day of step 22 has not happened yet**, so the review at the end is an empty template.

An incident is a time in which a company does not get the work that it pays for, or gets wrong work. A page of the pager is not yet one, and a customer's call may be one before any page comes.

## Declare it

Anybody at Stockroom may declare one, and an operator opens it. **When in doubt, open it.** An incident that turns out to be nothing costs one sentence.

| Severity | When | First word to the company | Then |
| --- | --- | --- | --- |
| 1 | Wrong work: a wrong or double payment, or one company's data at another. Or the worker does no work at all | Within 30 minutes | Every hour |
| 2 | The work is late: a level will be missed today | Within 1 hour | Every 2 hours |
| 3 | A small problem that the company would notice | On the same working day | When it changes |

1. Open `/service`, choose the company, and open the incident there. The first words are what the company reads.
2. **If the worker might do more harm, stop it first**: "Stop the worker" on the same page. No new run starts, a run that has begun goes to its end, and every event is kept. What a manager has approved still goes out.
3. When more than one company has it, each gets its own incident. Never name one company to another.
4. For another company's data, or a payment without an approval, stop everything (`RUNBOOK.md`, "When to wake somebody").

## Who does what

| Role | Does | Does not |
| --- | --- | --- |
| **Leader**: the person on duty, until somebody else says "I lead" | Decides, keeps the times, declares the end | Repair and write at once, when a second person is there |
| **Repairer** | Follows `RUNBOOK.md`, says what they are about to change before they change it | Change rows, or pay by hand |
| **Voice** | Writes to the company on the incident's page at the promised times, also when there is nothing new | Guess a cause or a time |

One person may have all three roles. Then the order is: stop the harm, tell the company, look for the cause.

## What the company hears

On `/status`, in words that a clerk uses. Three things: what does not work, what that means for their invoices, and when we write again.

- **Good:** "Your invoices are late today, because the worker's runs break off. None is lost, and nothing is paid twice. We write again within the hour."
- **Not good:** "We see elevated error rates in a downstream dependency."
- Say what is known. Do not promise a time for the repair.
- Say it when a mistake was ours.
- Nothing that was said is ever changed. A correction is a new line.

## Let the worker go on

1. The cause is gone, or can't strike again. Say how you know.
2. Press "Let the worker go on". The events that waited are queued at once, the oldest first. Every run reads the records first, so nothing is asked for twice.
3. If the worker still waits for a manager of the company after a fault, ask them to press "Let the worker try again" on My runs. An operator can't do it for them.
4. Watch one run until it has finished.
5. Send the last words, and close the incident. The alert ends by itself some minutes later.

## Afterwards

Within three working days, a review for every incident of severity 1 or 2. It asks how the system let it happen, and never who was careless. Somebody who acted did what made sense with what they saw at that time.

```text
# Review: <what happened, in one line>
Date, severity, company, leader:

What the customer felt, from when to when:
What it was, and how we found it:

Timeline (from the rows, and from the notes of the people)
| Time | What happened | What we saw and thought |

How long until: the first page / a person looked / the company was told / the harm stopped / it was over
What helped:
What made it slower. Which page, alert or document was missing or wrong:
Why the system allowed it. Ask "why" until the answer is something that we can change:
Where we were lucky:

What we change (each with a name, a date, and the test, alert or golden case that will show it)
| Change | Who | Until | How we will see that it works |
```

## The game day

`npm run game-day` in `actions/` breaks something at one company on this computer and does not say what. I am on duty. `RUNBOOK.md` says how to start it. Afterwards the facts are in `game-day.md`, and the review goes here.

`npm run game-day -- --stand-in` is the rehearsal, with a script on duty. Its report is `game-day.stand-in.md`, and it is no game day.

### Review of my game day

*Not done yet.*
