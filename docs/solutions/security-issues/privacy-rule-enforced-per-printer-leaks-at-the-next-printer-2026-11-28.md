---
date: 2026-11-28
category: security-issues
problem_type: a privacy rule over shared text is enforced separately at each place that prints it, so every fix closes the printer a review named and the next review finds another
components: [pipeline/checks/prePublish, pipeline/services/StorageService, pipeline/audit, pipeline/summaryHolds, pipeline/rewrite, pipeline/services/AlertService]
technologies: [typescript]
severity: high
volatility: stable
paths: [src/pipeline/checks/prePublish.ts, src/pipeline/services/StorageService.ts, src/pipeline/audit.ts, src/pipeline/summaryHolds.ts, src/pipeline/rewrite.ts, src/pipeline/services/AlertService.ts]
replaces: []
related: [name-clearing-rules-need-a-must-fail-fixture-per-word-class-2026-11-02.md, read-side-guess-of-write-side-fact-across-staged-writes-2026-10-07.md]
---

# A privacy rule enforced at each printer leaks at the printer nobody listed

## Problem

Gate evidence (the text a failed check quotes from a draft) can contain a resident's name. The project never prints one. That rule was enforced separately by each piece of code that printed evidence. Every review of PR #251 found one more place where a name could reach the screen, and each fix closed only the place the finding named.

## Context

#240 gated A5 on the LLM judge. The judge's A5 evidence quotes the failing words, which are the resident's name. The issue named one consumer to protect: "`gateEvidence` must not quote the judge's A5 evidence … The held-alert email reads it."

The same verdict text reached seven outputs: the alert email (`gateEvidence`), `summaries:held` (`gateFailsOfBestRound` in `StorageService.ts`), the held line (`formatHeldSummaryLine`), `summaries:recheck` (`describeRecheck`), `summaries:audit` (`auditSummaries`), the `summaries:release` refusal (`ReleaseRefused.details`), and the unchecked-reason text that any of them prints for a gate code could not check.

## Symptoms

Each review, in order, found what the previous fix missed:

1. The build withheld the judge's A5 quote in `gateEvidence`. The first review found that the judge's A2 quote of the same sentence still printed the name. It also found that `summaries:held` listed gates by its own copy of the decision rule, so it would have shown a judge A5 fail that only flagged, with its raw quote.
2. The fix withheld every gate's quote when A5 fails and moved redaction into one function. The held list and recheck now printed evidence where they had printed gate ids alone. The next review found that A1's tally check puts the whole draft sentence in its *unchecked* reason, so a name now printed where it had not before.
3. The fix shrank unchecked reasons to the word "unchecked" when A5 fails. The same review found that `summaries:audit` printed raw evidence and had never been routed through redaction. That bug predated the PR.
4. The next review found that redaction recognised an unchecked line by the prefix `unchecked`, which callers spelled two ways: `unchecked (why)` and `unchecked: why`.
5. The fix for that over-redacted code's own A5 reason. That reason already reads `[name]`, so shrinking it threw away the one line that said why the page held. The last review found this.

Every fix passed its tests and its breaker. What failed was coverage: no finding listed the other consumers.

## Root Cause

The rule ("no draft text leaves while A5 fails") is a property of the whole set of a meeting's failures, and it applies to the text wherever it goes. It was enforced per output, inside code whose job was formatting. Adding a printer, or a new kind of text such as an unchecked reason, needed no change to the rule, so nothing prompted anyone to apply it. Review only finds a printer it happens to read. The PR's delta-scoped re-reviews read the code each fix touched, and that code was always next to the printer just fixed.

## Learning Level

- **Level:** Structure
- **Feedback loop or delay:** Missing feedback. Nothing failed when a new path carried verdict text to an output. The only signal was a reviewer noticing, one printer per round.

## Rule Scope

- **Applies when:** text that may hold protected data (from model output, user input or a source document) reaches more than one output, and whether to withhold a line depends on the other lines in the set (here: is A5 anywhere in it).
- **Inverts or does not apply when:** the producer can remove the protected data itself, as code's A5 check does by writing `[name]`. Blanking at the producer is better than withholding at the output, because the line stays useful. Withholding everything on sight is a failure too (Symptoms, item 5). With a single output and a per-line rule, a check at that output is enough.
- **Sibling docs:** `name-clearing-rules-need-a-must-fail-fixture-per-word-class-2026-11-02.md` covers the producer side: a rule that clears a name needs must-fail fixtures. `read-side-guess-of-write-side-fact-across-staged-writes-2026-10-07.md` is the reason the held list now calls `decided` instead of re-deriving the outcome.

## Solution

One function sees the whole set and builds every printable line. A type makes it the only way to get one.

- `redactedEvidence(fails: readonly GateFailEvidence<CheckId>[]): RedactedEvidence[]` in `src/pipeline/checks/prePublish.ts`. `GateFailEvidence` is a tagged union (`fail` with `evidence`, `unchecked` with `reason`, `missing`, plus `judged`), so the function builds the unchecked text itself and no caller formats it first.
- `RedactedEvidence = string & { readonly __redacted: unique symbol }`. The only cast is inside `redactedEvidence`. Every printer's input is typed with it: `HeldSummary.gateFails[].evidence`, `formatSummaryHeldAlert`'s `evidence`, `AuditFinding.evidence`, `ReleaseRefused.details` and `gateEvidence`'s return. Raw verdict text passed to any of them does not compile.
- Callers redact the whole set before filtering it. `summaries:audit --check TRUNC` redacts every non-pass of a meeting first, so TRUNC's quote is still withheld when A5 fails and is not printed.

**Before** (`formatHeldSummaryLine`, one of the local copies of the rule):

```typescript
const namesResident = held.gateFails.some((fail) => fail.id === "A5");
// … namesResident ? fail.id : `${fail.id}: ${fail.evidence…}`
```

**After** (the printer cannot redact, and cannot skip redaction):

```typescript
readonly evidence: RedactedEvidence;   // HeldSummary
// … `${fail.id}: ${fail.evidence.replace(/\s*\n\s*/g, " / ")}`
```

## Prevention

**Code-level:** The `RedactedEvidence` brand is the mechanism. A new printer of held evidence has to take it, and the only way to get one is `redactedEvidence`. A new outcome on `GateFailEvidence` is a type error inside that function. The tests that pin the switch:
- `prePublish.test.ts`: "when an unchecked gate's reason quotes the draft and A5 fails, the line keeps only unchecked", and "A5's own unchecked line keeps its reason".
- `prePublish.judge.test.ts`: "when the judge fails A2 and A5 on one sentence, no line quotes the draft".
- `StorageService.test.ts`: "names no resident in a held summary's evidence when A5 fails".
- `audit.test.ts`: the `--check TRUNC` case.

One combination is not pinned yet: an unchecked A5 beside another gate's unchecked reason (PR #251 review S1).

**Process-level:** When an issue or finding says "X must not print Y", list every reader of Y before fixing one. Searching for the type or field that carries Y (`rg "gateFails|evidence"`) finds them; the issue's wording does not. A fix brief for a leak should name all of those readers, not only the printer the finding cited.

## Planning / Calibration Notes

- **What widened the work:** #240 named one consumer, and there were seven. 13 of PR #251's 30 commits were redaction fixes or their tests, against 2 for the prompt and the gate. It took five fix rounds over two days.
- **What tightened the work:** The convergence came from changing the type, not from adding another check. After the brand landed, the next two reviews found only a wrong spelling and an over-redaction, and no new printer.
- **Future planning adjustment:** When a slice touches data covered by the no-resident-names rule, the slice's boundary map lists every output that prints that data, found by searching for its type.

## Key Decision

**Decision:** Redact at output, in one function over the whole set, behind a branded type.
**Rationale:** The judge cannot be trusted to blank names in its own evidence, so redaction cannot happen where the text is produced. The withhold decision depends on the whole set, so it cannot be made line by line.
**Alternatives considered:** Gate ids alone wherever A5 fails (the old held list and recheck). That is safe, but it hides why a page held. Per-printer checks with shared tests, which are what leaked.
**Revisable:** Yes, if the judge's output schema gains a blanked-evidence field that code can verify contains no name.

## Related

- PR #251, issue #240 (PRD #193)
- #252: stale doc lines left by this PR
- Clustering check: no existing entry records this pattern. The nearest, `read-side-guess-of-write-side-fact-across-staged-writes-2026-10-07.md`, is about a reader re-deriving a fact only the writer knows. Here every reader had the fact and applied a rule to it separately.

## Shelf Life

Lasts as long as gate evidence quotes the draft and a resident's name can appear in it. It no longer applies if every check blanks names at the producer and a test enforces that.
