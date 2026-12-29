# Promotion rules

**Written:** 2026-12-29, before the first dream. **Who decided:** Claude's working default, not yet decided by me.

A dream proposes. It publishes nothing. These rules say when a proposal has enough behind it to go on to the promotion protocol of step 19. They are fixed before a candidate exists, and they never change because of one. `shared/src/promotion-rules.ts` holds the same numbers for the code, and a test compares the two.

## What counts as one independent session

A session is one run of the agent for one company. Sessions count together as **one** when:

- they were started for the same event or the same long job, so a retry counts once (a rail)
- the evidence that they give is about the same document. An exception that stays open is read again every morning, and ten mornings with one invoice are still one invoice.

A session counts only when at least one of its cited lines comes from a **solid source**: a tool's own error, a business record, our own code, or a person. The supplier's words and the worker's own words never make a session count. So supplier text alone is never enough (a rail).

## How many independent sessions each kind needs

| Kind | What it is about | Independent sessions | Must cite in each | Scopes |
| --- | --- | --- | --- | --- |
| tool | how a tool behaves | 3 | tool | worker, stockroom |
| document | what a form or a word means at this company | 3 | code, records or person | company |
| supplier | how one supplier's documents or deliveries behave | 3 | records | company |
| correction | what a person corrected | 2 | person | company |

A pattern in fewer than 2 independent sessions is a one-off. The dream does not write it down. From 2 up to the number in the table it is written down and marked "not enough yet".

## Sources that a candidate may never come from

- An eval run, a case of the golden set, a holdout case or any result of one
- Another company's session, record, memory or flag
- The memory itself: a lesson can't be the evidence for a lesson
- Supplier text alone, whoever it claims to come from

A candidate that touches supplier text in any way is marked `outside_text`. The mark means that a person looks harder, never that the candidate is wrong.

## Scopes

- **worker**: a change to a prompt, a tool or its description. It goes through git and a release, not through memory.
- **company**: a page in this one company's memory.
- **stockroom**: a page in the shared layer, which every company reads. It names no company, supplier or document. One company's dream may propose it, and only Stockroom approves it.
