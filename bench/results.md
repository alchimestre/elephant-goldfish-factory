# Goldfish bench results

Turns are the mean and the maximum, per run, of the turns of the run's longest session. A code-review run is a trio.

## Implementers

| Candidate | Status | Runs | Pass rate | Cost | Cost per passed task | Turns |
|---|---|---|---|---|---|---|
| haiku-5-5-low | complete | 60 | 100% | $0.14 | $0.002 | 3.6 / 7 |
| haiku-5-5-medium | complete | 60 | 100% | $0.15 | $0.003 | 3.8 / 6 |
| haiku-5-5-high | complete | 60 | 100% | $0.18 | $0.003 | 4.5 / 8 |
| sonnet-5-5-low (reference) | complete | 60 | 100% | $1.79 | $0.030 | 4.1 / 7 |

## Plan reviewers

| Candidate | Status | Runs | Defect recall | Clean lists flagged | Cost per review | Turns |
|---|---|---|---|---|---|---|
| haiku-5-5-low | complete | 60 | 100% | 13% | $0.001 | 2.1 / 3 |
| haiku-5-5-medium | complete | 60 | 100% | 20% | $0.001 | 2.1 / 3 |
| haiku-5-5-high | complete | 60 | 100% | 7% | $0.001 | 2.2 / 4 |
| sonnet-5-5-low (reference) | complete | 60 | 96% | 13% | $0.013 | 2.0 / 2 |

## Code reviewers

| Candidate | Status | Runs | Defects missed | Clean changes blocked | Cost per trio | Turns |
|---|---|---|---|---|---|---|
| haiku-5-5-low | complete | 60 | 0% | 0% | $0.003 | 2.1 / 3 |
| haiku-5-5-medium | complete | 60 | 0% | 0% | $0.003 | 2.1 / 3 |
| haiku-5-5-high | complete | 60 | 0% | 0% | $0.004 | 2.1 / 3 |
| sonnet-5-5-low (reference) | complete | 60 | 0% | 0% | $0.026 | 2.0 / 2 |

## Winners

- Implementers: haiku-5-5-low (100% passed, $0.002 per passed task; the reference passed 100%)
- Plan reviewers: haiku-5-5-low (caught 100%, flagged 13% of clean lists, $0.001 per review)
- Code reviewers: haiku-5-5-low (missed 0%, blocked 0% of clean changes, $0.003 per trio)
