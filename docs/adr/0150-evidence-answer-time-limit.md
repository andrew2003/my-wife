# ADR 0150: an evidence answer is read within the request time limit

Status: accepted (2026-12-24). #1434.

## Context

The web proxy drops a request after 30 s. `rules` read the files of an answer one after another, up to 28 s each, so the user could see an error for an answer that was then stored. A limit on the whole answer fixes that, but with a queue of reads the same readable files would be refused on every retry, and the fault could end penalised. Product principle 3: penalties rest only on hard facts, with the right to appeal.

## Decision

- One answer carries at most `EVIDENCE_MAX_FILES` files (default 4), all read at once. A file never waits for another. The route takes more files while the fault is open.
- The reads share `EVIDENCE_READ_BUDGET_MS` (default 26000), counted from the start of the request. `rules` does not start with 30000 or more.
- A read not finished in time refuses the answer and stores nothing.
- `AnswerFaultErrorCodeSchema` gains `rules.evidence_read_timeout` and `rules.evidence_too_many_files`. Neither reuses `rules.evidence_no_datetime`, whose text tells the user the file is bad.

## Consequences

- The limit on the number of files is not sent to the web, so the text asks for fewer files without naming the number.
- The web shows no answer form once a fault is `under_review` (as the design canvas draws it), so a web user cannot add files after an accepted answer. The web text therefore asks to keep the files that show the time most clearly. Whether the web should allow adding more is owner question Q-0043. Superseded: by option A of Q-0043 the web offers the form on a fault under review until its deadline (#1696).
- A provider that fails or times out inside `ai` (25 s) is still reported as `rules.evidence_no_datetime`: `ai` answers every failed reading alike. Telling them apart needs a change in `ai` (done in ADR 0152).
- Over the daily token cap, each file of a refused answer counts against `AI_EVIDENCE_READS_OVER_CAP`.
