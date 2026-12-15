# Entity review modal: compact suggestion by default

The review modal shows the whole evidence machinery for a simple suggestion.

## Specs

- **S1** — By default each group in the review modal shows only the suggestion: suggested account, concept/intent and confidence, plus the existing actions (save classification, discard, get a new suggestion). The verbose blocks — confirmed memory (scope, matching criteria, previous evidence), provisional interpretation (what it seems to represent, why, what cannot be assured), per-group interpretations — are collapsed behind one "Ver detalles" disclosure that starts closed. No behaviour, request or state changes.
- **S2** — The user's words: "solo le pedi la sugerencia" — and existing actions keep working (confirm, discard, new suggestion), existing tests updated to match the compact default.

## Tasks

- T1 — collapse the verbose blocks behind a closed "Ver detalles" (S1, S2) — writer

## Log

- L1: "Obtener nueva sugerencia que es todo esto porque lo haces tan complicado solo le pedi la sugerencia??????" (pasted the whole modal text: partial review, memory confirmed, criteria, evidence, provisional AI interpretation per group, save classification, discard, edit relationship, new suggestion).
