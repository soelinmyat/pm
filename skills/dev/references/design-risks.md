# Design Risks

One short checklist shared by Dev implementation (answer before writing code) and the Review exhaustive sweep (check every changed path against it).

## When it applies

The change performs runtime file reads or writes, manages file-backed or persisted state, takes or changes locks, runs work concurrently, or causes external effects (network calls, pushes, PRs, tracker writes). Merely editing source or documentation files in the repository does not trigger it.

## Checklist

Answer each item in one line that names the concrete control and how it is tested. "Not applicable" is a valid answer with its reason; an unanswered item is not. If an item has no safe answer, resolve it before coding (through RFC maintenance when it changes an approved approach).

- **Crash midway:** what state is left if the process dies between each write, and how does a rerun finish or roll back?
- **Concurrent runs:** which lock serializes every path that reads or writes the same resource, including creation?
- **Replay:** is a repeated call idempotent, and does it complete any unfinished side effect?
- **Legacy data:** do existing records, reports or archives still validate unchanged?
- **Limits:** what bounds sizes, counts and totals, and where are they enforced before reading?
- **Paths:** are symlinks, `..` and out-of-project paths refused on every read and write?
- **Accidents:** which inputs come from agents or users, and what keeps the action safe if one is wrong by mistake? Deliberate local forgery is out of scope: passing tests and a completed review are the quality bar.
