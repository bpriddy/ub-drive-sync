# Scheduler metrics (D54 item G)

`SchedMetrics` (`src/sched/metrics.ts`) listens to the scheduler and the limits
and logs what the D54 trial needs to decide on reading days ahead (#114). Use
is piecewise constant between events, so every number is an exact integral
over time: capacity, use or slots × milliseconds.

## Lines

- `[sched.day] {json}`: once per day, when its merge ends. It holds the
  `DayMetrics` fields below plus `slotCapMsDuringMerge` (file-slot capacity ×
  time during the merge) and `ok` (whether the merge succeeded).
- `[sched.gap] {"scope","date","gapToNextDayMs"}`: when the scope's next day
  opens. The gap isn't known when the day line is written, so the day line
  carries `-1` there.
- `[sched.util] {json}`: every `utilEveryMs` (default 60 s), `used` against
  `cap` per resource (an unbounded `cap` prints as `null`), the open days,
  and the waits since start, total and unattributed.

## Fields of `[sched.day]`

| Field                       | Meaning                                                                                                                                      |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `files`                     | Files in the day.                                                                                                                            |
| `readMs`                    | From the day opening to its last file read.                                                                                                  |
| `meanBusySlots`             | This day's file slots × time ÷ `readMs` (0 for a day with no files).                                                                         |
| `mergeMs`                   | From the merge starting to it ending.                                                                                                        |
| `gapToNextDayMs`            | From this merge ending to the scope's next day opening (drain and claim).                                                                    |
| `waitMsByResource`          | The `waitedMs` of acquisitions made by this day's tasks, per resource.                                                                       |
| `headroomSlotMsDuringMerge` | (file-slot capacity − busy slots across every scope) × time while this day merged: the room reading this scope's next day could have used.   |
| `idleMsByResource`          | (capacity − use) × time per resource from the day opening to its merge ending, process-wide. A resource with no finite capacity is left out. |

File slots are counted from the scheduler's `fileStarted`/`fileDone`. Every
other resource's use comes from `acquired`/`released`, against `capacity(r)`
at that moment, and a `capacityChanged` closes the segment at the old value.

**Attributing waits.** `acquired` doesn't say who acquired, so it reads the
task context (`src/sched/context.ts`): the limits call it inside the task, so
the scope and day are those of the waiting task. A wait counts to that day
only when that day is open. Waits outside any task (the legacy one-day path,
the CLI) or for a day no longer open stay process-wide, in the `[sched.util]`
line's `waitMsUnattributed`, rather than being guessed onto a day. This keeps
each day's waits exact when scopes overlap.

## Reading the trial

Read headroom as a share of slot capacity during merges:
`headroomSlotMsDuringMerge ÷ slotCapMsDuringMerge`. A share near 1 for most
days means slots sat free while scopes merged, so read-ahead (#114) has room
to use. A share near 0 means other scopes already fill the slots. Next to it:
`meanBusySlots` against capacity shows whether one day can fill the pool,
`waitMsByResource` shows which limit binds, and `idleMsByResource` shows which
are oversized.

Summarize the days by size band (sparse < 100 files, full 100–999; the 47k
day stands alone) from a saved log:

```sh
grep -o '\[sched.day\] {.*' run.log | sed 's/^\[sched.day\] //' | jq -s '
  map(select(.ok))
  | group_by(if .files < 100 then "1 sparse" elif .files < 1000 then "2 full" else "3 huge" end)
  | map({
      band: (if .[0].files < 100 then "sparse" elif .[0].files < 1000 then "full" else "huge" end),
      days: length,
      files: (map(.files) | add),
      meanReadMs: (map(.readMs) | add / length),
      meanMergeMs: (map(.mergeMs) | add / length),
      meanBusySlots: (map(.meanBusySlots) | add / length),
      headroomShare: ((map(.headroomSlotMsDuringMerge) | add)
                      / ([(map(.slotCapMsDuringMerge) | add), 1] | max)),
      waitMs: (map(.waitMsByResource | to_entries[]) | group_by(.key)
               | map({key: .[0].key, value: (map(.value) | add)}) | from_entries),
      idleMs: (map(.idleMsByResource | to_entries[]) | group_by(.key)
               | map({key: .[0].key, value: (map(.value) | add)}) | from_entries)
    })'
```

The gaps join on `scope` and `date` from the `[sched.gap]` lines. Days per
hour per scope come from `scopeRate(scope)`.
