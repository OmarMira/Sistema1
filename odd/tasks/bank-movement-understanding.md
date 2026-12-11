# Entender movimiento en Bancos
Local, uncommitted unit on feat/entity-review-workflow at a0750c62a150d9efdb9d0933f05602e648b3017e. Preserve unrelated changes.

## Specs
S1. «Bancos → Detalle de cuenta → Movimientos recientes.» «Se consulta solamente el movimiento seleccionado.» «Reclasificar» conserva su comportamiento. No touching standalone prototype. Distinguish all five existing results; use only actual evidence and alternatives.
S2. «El servidor valida empresa, usuario y destinatario.» Delegate to prepareEconomicSuggestion, acknowledgeEconomicSuggestion, presentEconomicSuggestion; no changes to existing services, permissions or audit writer. Return server-derived candidate IDs with PREPARED.
S3. «DELIVERED acredita únicamente los candidatos recibidos.» «PRESENTED acredita únicamente los candidatos realmente mostrados.» Test partial presentation, early close, account change, network failure, and exact retries. Never equate with reading or acceptance.
S4. «No se modifican clasificaciones, reglas ni asientos.» «La integración no depende del historial económico bloqueado.» No R3 work.
S5. «No crear ni modificar migraciones. No ejecutar migraciones fuera del entorno temporal.» Use guarded run-economic-prepared.mjs, verify fresh cluster identity before SQL. Real integration proof, TypeScript, relevant regressions; no commit, push or merge.

## Tasks
T1 S2,S4,S5 server routes and PostgreSQL route integration: 42/42 including four route tests after correcting the foreign-movement 404. No commit.
T2 S1,S3,S4 real bank row and presentation lifecycle: 10/10 isolated component tests. No commit.
T3 S1-S5: typecheck exit 0, no direct history reference in integration files. PostgreSQL 16 on 127.0.0.1:50548, owned temporary cluster verified before 33 checked-in schema files, stopped and removed. Component and real server/DB paths tested separately; no browser-to-DB E2E or viewport visibility proof. Independent commit-bound verification unavailable; no commit authorized.

## Log
L1: «ORDEN — DESBLOQUEAR E IMPLEMENTAR «ENTENDER MOVIMIENTO»». «Nunca alterar datos reales sin autorización. Las pruebas destructivas están permitidas únicamente en entornos descartables cuya identidad y aislamiento se hayan verificado previamente.»
