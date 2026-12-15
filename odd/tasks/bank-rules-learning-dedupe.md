# Bank rules: learning flow duplicates + Auto-coincidencias count

Feature requested after the bank-rules module roadmap closed: the learning
flow creates duplicate rules and the Auto-coincidencias column reads 0.

## Specs

- **S1** — The learning flow (`POST /api/learning/rules`) must not create a second rule for the same pattern and direction. If a rule already matches the same signature (`conditions` + `transactionDirection`, the shared notion used by `matchingActiveRules`), reuse or update it, or reject with an explicit conflict — never insert another row. Same rule as the manual door added in #171.
- **S2** — The column "Auto-coincidencias" must show the real number of movements matching a rule. If the pattern occurs in unresolved movements (e.g. descriptions containing 'laura quijano'), the column must not read 0.

## Tasks

- T1 — learning/rules create dedupe (S1) — PR #184, merge 1197b04 — done
- T2 — Auto-coincidencias count (S2) — PR #186, merge 95fac5d — done
- T3 — detail GET/PUT and POST report the same real count as the list (S2) — PR #187, merge 6ae56cb — done

## Log

- L1: "el modulo de reglas bancarias es una verdadera porqueria mira lo que hizo la mierda que hiciste con tanto codigo tantos dias y tanta plata perdida" + screenshot: two rules named "3010 / Owner's Equity - Laura Quijano", condition "Contiene 'laura quijano' (Débito)", accounts 3010-03 and 3010-02, both Inactivo, Auto-coincidencias 0.
- L2: "no toques la base de datos para borrar nada, ya lo hice y el unico que puede borrar soy yo" — the parent never deletes or edits rows in the user's database; the user already removed the two duplicate rules by hand.
- L3: local test database accountexpress_test rebuilt (36/36 migrations) so the documented vitest runner works again; no user data touched.
