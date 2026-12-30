#!/usr/bin/env bash
# The way around the action layer stays closed, and so does the way into published memory. This searches the source for the
# rules of ARCHITECTURE.md, and fails with the rule, the file and the line when it finds something outside the files that the rule
# allows. The last check is about JOB.md: every file that it names must be there.
#
#   bash scripts/check-architecture.sh          from any folder. CI runs it with the tests.
#
# It fails, and never passes, when a folder is missing or a search itself fails.
#
# What it can't catch. It reads text, it doesn't run anything:
#   - an address, a table or a module name that is put together at run time, or comes from a setting or a database
#   - SQL that is split so that the verb and the table are on different lines
#   - a new table, key or address that no pattern below names yet
#   - a call through a library, or code in node_modules, .cloudflare or another repository
#   - whether an allowed file does the right thing. The tests of actions/ and Postgres' own rules are there for that
#   - somebody who changes this file. A rule and the code that it governs never change in the same commit
#   - tests: a test may write to its own Postgres and stand in for the accounting system
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || { echo "The step's folder is missing."; exit 1; }

PARTS=(actions agent connector evals portal shared)
# What every rule needs: when one of these moves, the rule below must move with it.
NEEDED=(actions/src/accounting.ts actions/src/api.ts actions/src/cases.ts actions/src/db.ts actions/src/dispatcher.ts actions/src/index.ts actions/src/lifecycle.ts agent/src/actions.ts portal/src/actions.ts)
bad=0
for part in "${PARTS[@]}"; do [ -d "$part" ] || { echo "MISSING FOLDER  $part/ is not there, so nothing about it is known."; bad=1; }; done
for file in "${NEEDED[@]}"; do [ -f "$file" ] || { echo "MISSING FILE  $file is not there, so a rule about it checks nothing."; bad=1; }; done
[ "$bad" -eq 0 ] || exit 1

# rule <name> <pattern> <allowed paths, a regular expression, or "-"> <folders...>
rule() {
  local name=$1 pattern=$2 allowed=$3 found status line file
  shift 3
  found=$(grep -rnEi --include='*.ts' --include='*.js' --include='*.mjs' --include='*.sql' --include='*.sh' --include='*.yaml' --include='*.json' \
    --exclude-dir=node_modules --exclude-dir=.cloudflare --exclude-dir=.wrangler --exclude-dir=dist --exclude-dir=.local-state --exclude-dir=test --exclude=package-lock.json \
    -e "$pattern" -- "$@")
  status=$?
  # grep: 0 found something, 1 found nothing, anything else went wrong.
  if [ "$status" -gt 1 ]; then echo "SEARCH FAILED  $name (grep ended with $status)"; bad=1; return; fi
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    file=${line%%:*}
    if [ "$allowed" != "-" ] && [[ $file =~ ^($allowed)$ ]]; then continue; fi
    echo "BROKEN  $name"
    echo "        ${line:0:240}"
    bad=1
  done <<< "$found"
}

TABLES='(actions\.)?"?(ledger|outbox|approvals|case_events|case_turns)"?'

# 1. Only actions/ writes ledger, outbox or approvals rows. The others don't even name the tables or the role.
rule "1. Only actions/ touches the ledger, the outbox and the approvals" \
  "(insert into|update|delete from|truncate( table)?|merge into|copy|from|join) +$TABLES\\b|\\bactions\\.(actions|approvals|ledger|outbox|case_events|case_turns|ap_policies)\\b|actions_runtime" \
  'evals/src/world\.ts' "${PARTS[@]:1}"

# 2. Only the dispatcher calls the accounting API. api.ts and index.ts make its client and hand it over, and never call it.
rule "2. Only the dispatcher calls the accounting API: its address and key" \
  'ACCOUNTING_(URL|KEY)|localhost:8792|stockroom-company|/entries\b' \
  'actions/(src/(accounting|api|index)\.ts|cloudflare\.config\.ts|vitest\.config\.ts|scripts/(dev|fake-accounting)\.ts)|portal/vitest\.config\.ts' "${PARTS[@]}"
rule "2. Only the dispatcher calls the accounting API: its client" \
  'accountingApi|/accounting\.ts["'"'"']' 'actions/src/(accounting|api|index|dispatcher)\.ts' "${PARTS[@]}"
rule "2. Only the dispatcher calls the accounting API: the call" \
  '\bsend\(' 'actions/src/dispatcher\.ts' actions

# 3. Nobody outside actions/ imports its code. The evals run its rules on a Postgres in memory, and may import two files.
rule "3. No file outside actions/ imports its database or accounting client" \
  '(from|import\(?|require\() *["'"'"'`][^"'"'"'`]*actions/(src|scripts|db)/' 'evals/src/world\.ts' "${PARTS[@]:1}"
rule "3. The evals import the rules of actions/, and no client" \
  'actions/src/(accounting|api|db|dispatcher|index)\.ts["'"'"']' - evals

# 4. Nothing that the worker can call writes an approval. Its key can only ask, and only lifecycle.ts writes the row.
rule "4. The worker never holds the key that can answer" \
  'PORTAL_ACTIONS_KEY|/v1/(answers|waiting|states|events|case|decisions|turns|closed|reviews|service|billing)\b' - agent connector shared evals
rule "4. Only answer() in lifecycle.ts writes an approval" \
  "(insert into|update|merge into|copy) +(actions\\.)?\"?approvals\\b" 'actions/src/lifecycle\.ts' actions/src

# 5. The case record only grows.
rule "5. case_events is only ever inserted into" \
  '(update|delete from|truncate( table)?|merge into|drop table( if exists)?) +(actions\.)?"?case_events\b|(disable trigger|session_replication_role)' - "${PARTS[@]}"
# 005_turns.sql, 006_reviews.sql, 007_service.sql and 008_billing.sql add words that a step may be. They change no row, and disabling a trigger is still refused above.
rule "5. No other file changes the table of the case record" \
  'alter table +(if exists +)?(only +)?(actions\.)?"?case_events\b' 'actions/db/migrations/(005_turns|006_reviews|007_service|008_billing)\.sql' "${PARTS[@]}"
rule "5. Only cases.ts writes the case record" \
  '(insert into|copy) +(actions\.)?"?case_events\b' 'actions/src/cases\.ts' actions/src

# 6. The part that runs the model has no store that another run reads. It gets a memory as text, and hands back notes and flags.
rule "6. agent/ reaches no file store and no Postgres, so it can't change a published memory" \
  '\br2\(|R2Bucket|hyperdrive|["'"'"']pg["'"'"']|memory/published|insert into (versions|flags)' - agent

# 9. A bill comes from accounting's confirmation. So one file writes it, and nothing but the job and the scripts reaches Stripe.
rule "9. Only billing.ts writes outcomes, disputes and credits" \
  '(insert into|update|delete from|truncate( table)?|merge into|copy) +(actions\.)?"?(outcomes|disputes|credits|billing_accounts)\b' 'actions/(src/billing\.ts|scripts/billing-(setup|month)\.ts)' "${PARTS[@]}"
rule "9. Only the billing job and the billing scripts reach Stripe" \
  'STRIPE_(URL|KEY)|api\.stripe\.com|localhost:8794|\bstripe(Api|Call)\b|billing/meter_events' 'actions/(src/(stripe|index)\.ts|cloudflare\.config\.ts|vitest\.config\.ts|scripts/(billing-[a-z]+|dev|fake-stripe)\.ts)|portal/vitest\.config\.ts' "${PARTS[@]}"
rule "9. No live key of Stripe is written anywhere" \
  '(sk|rk)_live_[A-Za-z0-9]' - "${PARTS[@]}"

# 10. A company comes in by its file. A name in the code that serves companies would make it one company's code.
rule "10. No code that serves companies names one" \
  'multan|karachi.?foods|lahore.?traders' 'shared/src/company-file\.ts' actions/src agent/src connector/src portal/src shared/src
# onboard.ts only runs each part's own script. With a database client or a request of its own, a table would have two writers.
rule "10. The onboarding writes to no database and calls no service itself" \
  "[\"']pg[\"']|\bfetch\(|insert into|update [a-z_.]+ set|delete from" - scripts/onboard.ts scripts/company-file.ts
[ -n "$(ls onboarding/*.json 2>/dev/null)" ] || { echo "BROKEN  10. onboarding/ has no company"; bad=1; }

# 7. The job definition names what enforces each line. A file that has moved would leave the line without anything behind it.
found=$(grep -oE '`[A-Za-z./_-]+/[A-Za-z0-9./_-]*`' JOB.md | tr -d '`' | sort -u)
[ -n "$found" ] || { echo "BROKEN  7. JOB.md names no file"; bad=1; }
while IFS= read -r line; do
  [ -z "$line" ] || [ -e "$line" ] || { echo "BROKEN  7. JOB.md names $line, and it is not there"; bad=1; }
done <<< "$found"

# 8. An alert that sends somebody to a section of RUNBOOK.md that is not there costs them the first minutes.
headings=$(grep -E '^#+ ' RUNBOOK.md | sed -E 's/^#+ +//; s/`//g' | tr 'A-Z ' 'a-z-' | tr -cd 'a-z0-9_\n-')
found=$(grep -E '^  look\(' portal/src/alert-rules.ts | sed -E 's/^  look\("[a-z_]+", "(page|day)", "([a-z_-]+)".*/\2/' | sort -u)
[ -n "$found" ] || { echo "BROKEN  8. No alert names a section of RUNBOOK.md"; bad=1; }
while IFS= read -r line; do
  grep -qxF -- "$line" <<< "$headings" || { echo "BROKEN  8. An alert names the section \"$line\" of RUNBOOK.md, and it is not there"; bad=1; }
done <<< "$found"

[ "$bad" -eq 0 ] || { echo "The architecture check failed."; exit 1; }
echo "Architecture checks passed: the five rules of the action layer, the one of the memory, the one of the bill, the two of a new company, the files of JOB.md, and the runbook sections of the alerts"
