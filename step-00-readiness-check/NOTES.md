# Step 00 notes: Are You Ready? Readiness Check

Route: Semester edition / Fast track / On my own
Hours: in class ___ · at home ___ · total ___

## Results

| Check | Result |
| --- | --- |
| 1. A Part I server you can build on | Pass (2026-12-28) |
| 2. Git, GitHub Desktop and your Claude project | Set up; passes when I push the commit and tag |
| 3. A Console workspace with a spending limit | Key in place (zero-cost route); daily limit still to confirm |
| 4. Reading an agent loop in TypeScript | Pass (2026-12-28), on the second try |
| 5. Reading a trace | Still to do |
| 6. Managing AI work | Still to do |

## 1. A Part I server you can build on

- Highest tag in my learn-mcp fork: `step-21-done-v2`.
- Run on 2026-12-28 in `step-21-capstone-mcp-app`, against a local database:
  - `npm test`: 14 of 14 passed, including "cross-tenant isolation: users, companies and stale writes".
  - `npm run test:db`: passed (forced row-level security, roles, and one company refused another's purchase order).

## 2. Git, GitHub Desktop and your Claude project

- Fork cloned; `origin` is my own fork.
- Claude Code is denied git commit, git push and creating tags by `.claude/settings.local.json` (git-ignored).
- Claude project made in the Code tab, with my fork, my local folder and the "never commit or push" instruction.
- Skill self-tests in the Claude app, 2026-12-28: work-checker 53 of 53, practice-questions 39 of 39.
- On my Windows PC the same self-tests fail (work-checker 52 of 53; practice-questions stops with an error), because of how the scripts handle `npm` and backslash paths on Windows. So I run the typecheck and tests by hand, and don't rely on the checker's `--run` here.

## 3. A Console workspace with a spending limit

Zero-cost route: a free API key in place of a Console workspace.

- Provider: Groq
- Model: `qwen/qwen3.8-27b` (Groq marks it as a preview model, so it may change or be withdrawn)
- Daily limit: to confirm at https://console.groq.com/settings/limits (its docs page showed 100 requests a day on 2026-12-28)
- Key only in the git-ignored `.env`: yes, I pasted it there myself on 2026-12-28. No key was found in the files to commit.

## 4. Reading an agent loop in TypeScript

My answers about the 43-line practice loop Claude wrote (checked by Claude, all three right):

- Where the loop stops: do jagah. Line 31: stop_reason "tool_use" na ho to jawab print hota hai aur break. Line 26: turn < 5, yani zyada se zyada 5 chakkar.
- Where the tool runs: line 36 par, getStock(...). Yeh mere apne code mein chalta hai, model ke andar nahi. Function line 16 par bana hai. Model ne sirf tool ka naam aur input diya.
- What is sent back after it runs: line 37 par tool_result banta hai (tool_use_id aur output ke sath). Fail ho to line 39 par, is_error: true ke sath. Line 42 par sab results role "user" ke message mein messages array mein jate hain. Agle chakkar mein line 27 poora array model ko bhejti hai.

First try: the ideas were right but the line numbers were missing, and I had treated every stop as a finished answer. A stop can also be a cut-off answer (`max_tokens`) or a refusal.

## 5. Reading a trace

- Slowest span:
- Failed tool call, if any:

## 6. Managing AI work

My four-part brief for "close this week's supplier invoices for one company":

What the worker may never do without a person:

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
