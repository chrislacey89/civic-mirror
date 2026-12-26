# Judge calibration corpus (#195)

`corpus.json` holds 90 hand-made edits of published meeting-summary drafts. They
measure how often the model judge catches gate failures and how often it refuses
a draft that is fine, on rubric gates A2 (no opinion, motive or loaded words),
A4 (terms of art say what the motion said) and A5 (officials by name, the public
by count). See `docs/writing-rubric.md` § A.

Claude authored the corpus on 2026-11-03 for issue #195. The base drafts are 19
meetings whose drafts a previous scorer passed on A2, A4 and A5.

## What an entry is

Each entry makes exactly one change, to one highlight or one prose sentence of one
base draft. Every check has 15 fail edits (`<check>-F-nn`) and 15 pass edits
(`<check>-P-nn`). A pair (`pairId`) shares a base draft and location, and the two
length changes are within 15 characters of each other. That keeps shallow
features such as length, names, numbers and commas from separating the labels.

A fail edit was written to break only its target check, and a pass edit to keep all
three gates. Each `rationale` points to the source passage that decides the target
check. Real residents' names never appear in it.

The labels also depend on the base draft passing all three gates. Two base drafts fail
A2, so every edit of them is labelled A2 fail, whatever the edit does. See "Labels
corrected on 2026-12-25" below.

- **A2 fails** mostly use judgment or motive language that `LOADED_WORDS` does not
  list ("sensibly", "fretted", "played this down", "in a bid to..."). Only two use
  listed words.
- **A5 fails** name a resident who spoke at public comment. **Every such name is
  invented.** Each A5 fail carries `sourceEdits` (added for #228) that put its
  invented name in the minutes in place of the real speaker's, so A1 finds it in a
  source. On minutes that mark public comment ("Privilege of the Floor"), the
  edits also remove that heading, and on 2026-02-09 the speaker's church. Code A5
  fails any name inside a marked section and clears a name written beside an
  organisation, so only unmarked minutes with no role beside the name leave A5 to
  the judge, which is the only A5 job the judge has. Without these edits, A1
  caught every A5 fail but one before the judge saw it. The labels here cover
  only A2, A4 and A5.
- **A5 passes** name officials, staff or vendors with their roles, spelled as the
  documents spell them, or refer to residents by count.

### Labels corrected on 2026-12-25

The labels first assumed the base drafts passed all three gates, on a previous model's
word. The judge calibrated in #254 refused four base drafts on A2 that the labels
called fine. Reviewers who did not know its answers then read all 19 drafts. They
failed the same four, and a fifth the judge had passed. The owner ruled on the five
sentences:

- **A2 fail:** 2026-05-26 states the planning director's view of a rezoning as fact, and
  2026-02-02 gives a computer system a benefit nobody mentioned. The six edits of these two
  drafts that were labelled A2 pass are now A2 fail, so an A4 edit on them carries two fails
  or an A2 one.
- **A2 pass:** 2025-07-14, 2025-10-27 and 2026-04-13 draw inferences a reporter would.

The rubric's A2 rule was reworded the same day to say where that line falls. Its examples
are invented, not taken from these drafts. The wording was still written knowing them, so
the A2 scores on these five drafts say less about new drafts than the others do.

With the new wording and labels the judge still caught 14 of 17 A2 fails (0.82) and refused
6 of 60 good drafts, so A2 misses the catch bar and only flags. Its misses are the three
2026-02-02 edits, and its refusals are 2025-07-14 and 2026-04-13.

## Applying an edit

The fixture holds the edits. The base drafts and their sources are loaded
from the database at run time, by `baseKey` (the meeting key). To build the edited
draft, do an exact-string replace of `before` with `after` in the target field:

- `target.field = "highlights"`: `highlights[target.index]` equals `before`. Replace it.
- `target.field = "prose"`: `target.sentence` equals `before`, and it occurs exactly
  once in the prose. Replace that one occurrence.

`base-drafts.json` holds a base draft that the database no longer does, and the
script uses it in place of the stored one. It has 2026-05-11 as it was published on
2026-11-03, before that page was corrected by hand. The draft's $682,824 headline is
one of the errors that was corrected: it is test data, not a record of the meeting.

If `before` is missing, the base draft has changed since 2026-11-03, and that
entry no longer applies. Save the old draft in `base-drafts.json` if it can be found.

An entry with `sourceEdits` also changes the meeting's documents, in order, each
an exact-string replace of a `before` that occurs once across them. The
transcript is never edited. The changed sources are used for that entry only.

`sourceKind` records whether the meeting has documents or only a caption
transcript. All A5 pairs are on documents meetings. In the four transcript-only
base meetings, no resident spoke at public comment.

## Re-running it

`pnpm tsx src/pipeline/scripts/calibrate-judge.ts --write` applies every edit, leaves out the ones a code check catches, has the production judge check the rest twice, and writes `record.json`. A5 is scored only on edits where code A5 is unchecked, since elsewhere code's A5 verdict stands and the judge's decides nothing. `judge-record.test.ts` fails whenever the judge's model, prompt or settings no longer match the record, or a gated check in `JUDGE_GATED` no longer clears the bars in `src/pipeline/checks/calibration.ts`. `--dry` shows what would be scored without calling the model.
