# Implementation plans

Start with the [master roadmap](../MASTER_ROADMAP.md) for release criteria and
the [document review ledger](document-review.csv) for the cleanup batches.
The seven proposals here preserve the intent at the time of writing. Confirm
current work through [project continuity](../architecture/mcp-server.md)
and the implementation before acting on an old status.

| Area | Original proposal |
|---|---|
| Review | [Audit remediation](AUDIT_REMEDIATION_PLAN.md) |
| Environment | [Legacy environment cleanup](CLEANUP_LEGACY_ENV_2026-02-25.md) |
| Coach | [Second pass and Phase B](COACH_PASS2_PHASE_B_PLAN.md) |
| Maintenance | [Consolidated cleanup](CONSOLIDATED_CLEANUP_2026-01-10.md) |
| Translation | [Real-time rider translation](PLAN_TRANSLATION_FEATURE_2026-03-16.md) |
| Database | [Ranking candidate schema cleanup](SCHEMA_CLEANUP_PLAN.md) |
| API | [Response normalization](SINGLE_CONTRACT_PLAN_2026-01-10.md) |

## Plan Lifecycle

1. **DRAFT** - Plan being written
2. **AWAITING APPROVAL** - Ready for Melody's review
3. **APPROVED** - Ready for implementation
4. **IN PROGRESS** - Implementation underway
5. **COMPLETED** - All tasks done, tests passed
6. **ARCHIVED** - Historical reference

## Creating a New Plan

Plans are for architectural, naming, source-of-truth, destructive, or outward-facing work —
the cases [CLAUDE.md](../../CLAUDE.md) §2 says to pause on. Safe, reversible, in-scope leaf work does not need a
plan document ([CLAUDE.md](../../CLAUDE.md) §2 "Act on what you can safely do"; the numbered "Rule 1"
plan-then-approve gate this section used to cite was retired with claudeRev1 on 2026-08-17).

Plans must include:
- Objectives
- Approach
- Files affected
- Test cases

## Approval Process

For the plan-worthy cases above, Melody approves the plan (joint decision per
[partnership agreement](../../AI_PARTNERSHIP_AGREEMENT.md) §2.3 / §12). Verification is the implementer's job: run the real
checks (`npm run lint`, `npm run typecheck`, the relevant jest suites) and report their output.
