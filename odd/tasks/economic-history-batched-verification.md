# Economic history batch verification
Branch feat/entity-review-workflow, base 02199ef82443fa1cdbccc36088b6f3354c0f52c5. No commit.
## Specs
S1 «Implementar enumeración completa de candidatos mediante paginación determinista dentro de la misma instantánea `RepeatableRead`.» «Un candidato no demostrado impide declarar el historial completo.»
S2 «Continuidad exacta mediante `hash` y `previousHash`.» «Evitar una consulta SQL individual por enlace siempre que sea posible.» Preserve exact HMAC, fork detection across boundaries, tenant isolation, bounded memory, prior V1 → V2. No dates as proof.
S3 «VERIFIED: todos los eventos relevantes han sido identificados y sus relaciones necesarias verificadas.» «INCOMPLETE: se alcanzó un límite de recursos o de procesamiento antes de terminar.» «INVALID: se demostró adulteración, bifurcación o inconsistencia.» Verify consumers first.
S4 PostgreSQL acceptance: prior V1 → V2; subsequent correction/withdrawal; 280 relevant events (140 before, 140 after); 1,000/10,000 legitimate links; forks inside/across batches; tamper; other company/recipient; partial on budget; no audit/memory/accounting writes; existing regressions. Measure real runtime, SQL, memory when possible. TypeScript and audit regressions. No timeout increases.
S5 Only src/memory/economic-history.ts and tests/portable-recovery-postgres/economic-prepared.pg.test.ts, plus isolated temporary diagnostics and this approved record. No migrations, indexes, writer changes, bank integration or commits.
## Tasks
T1 S1–S5 writer complete: 38/38 PG, 107/107 audit, TypeScript exit 0; no commit.
T2 S1–S5 blocked: independent verifier requires a committed candidate; commit not authorized. Native assessment unassessable on mixed dirty tree.
## Log
L1 «ORDEN — IMPLEMENTAR ALTERNATIVA A: HISTORIAL COMPLETO Y VERIFICABLE». «que Sistema1 jamás certifique como completo un historial incompleto y que pueda verificar una cantidad razonable de operaciones sin realizar cientos o miles de consultas individuales innecesarias».
L2 User approved only this additional tracking file. Index empty, baseline fingerprints match prior diagnostic. Reproduction scripts: OS temp gpRyzVPT/tmp.iWMV9JCuZg.
