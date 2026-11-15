# Keep pending accounting work visible

Knowing an entity is not the same as resolving its movements. The entity classification dialog keeps eligible movement groups visible after saving a relationship or creating a rule, and its badge counts those groups—not unsaved relationships.

## Quick path

1. Review the relationship and the movement concept. A recorded name match is advisory context, not a confirmed identity.
2. **Save relationship** to record the link. Optionally choose an intent and a company account and request **Create rule**.
3. Read the result. The card stays pending; use **Edit relationship** or **Create rule** for a deliberate next action. Neither opening the form nor cancelling it saves again.
4. Review and apply movements separately through the accounting workflow. This dialog does not call an apply endpoint.

## What each result means

| Result | Consequence |
| --- | --- |
| Relationship saved | The relationship is recorded; no rule or movement application is implied. |
| Rule created | The server explicitly confirmed rule creation; the displayed movements are still pending. |
| Rule needs review | The relationship was saved, but a warning, `requiresReview`, or missing rule confirmation prevents a rule-created claim. Review the warning before retrying. |
| Empty queue | No eligible pending movement groups were detected—not merely that every entity is known. |

The same entity can receive and send money for different concepts. A relationship must not imply one universal account. The existing detector and classification API remain unchanged; this change does not add concept grouping, simulation, or application.

## Direction-aware advisory memory (T3a)

The shared treatment reader accepts an optional debit/credit request. It validates stored direction and filters compatibility **before** deciding absence, a single match, or ambiguity. Intentional stored `any` remains compatible with either direction under existing system semantics; missing, null, or invalid direction is not `any`. Multiple compatible records remain an error, even for the same account—there is no confidence ranking or precedence rule.

The advisory entity enricher passes its existing direction to this reader. No compatible exact treatment allows the existing human-authorized structural fallback; incompatible structural patterns stay excluded. Suggestions still require membership in the supplied active-company Plan of Accounts and retain stored confidence, lineage, and historical evidence without writes.

Omitting direction preserves the legacy reader exactly, including old malformed content and ambiguity. A null enricher direction takes that legacy path. This does not make every entity treatment universal, resolve mixed-direction/concept grouping (T8), or complete T3: auditing authoritative import/conversational consumers remains separate.

## Eligibility and safety

The read-only smart-classify GET keeps the existing company-context and banking-entitlement guards and reuses `eligibleForClassificationWhere`: active-company transactions only, unreconciled, unignored, without a journal entry, matched rule, or GL account. Recorded relationships from EntityContext or active CompanyKnowledge names/aliases add advisory metadata; they never remove eligible candidates. Unavailable relationship context must not suppress the queue.

Saving disables the immediate save affordance and guards in-flight duplicate requests. Closing and reopening fetches the eligible queue again; saved session state is not evidence of applied accounting work.

## Offline regression checks

`vitest.entity-suggestions.config.ts` mocks persistence and providers and does not load `.env`, push/seed databases, or call web services. Fictitious fixtures cover known entities with new concepts, mixed directions, unknown candidates, empty eligibility, tenant guards, saved-but-pending cards, explicit next actions, and rule-review warnings. These are behavioral regressions, not a measured accounting-accuracy improvement.

`vitest.entity-memory.config.ts` is the separate offline T3a runner (no environment-file loading or database setup). Its three suites use synthetic memory fixtures and fail-closed database mocks to cover direction filtering, legacy preservation, structural fallback, tenant isolation, account membership, confidence/lineage/evidence, and read-only behavior. These checks do not establish a measured accuracy improvement.

Browser/layout verification remains separate from these route and jsdom tests.
