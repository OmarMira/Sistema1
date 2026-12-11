# Economic suggestion preparation
Internal PostgreSQL receipt only. Base f3be60c; no delivery or commit.

## Specs
S1. «Implementar únicamente la operación interna `PREPARED`, sin endpoint ni interfaz.» «Registrar todos sus eventos con `AuditLog.entity = "EconomicSuggestionEmission"`.»
S2. «Obtener empresa, actor y destinatario desde el contexto autenticado; el destinatario inicial será el usuario solicitante.» «Conservar movimiento, cuenta, contenido exacto, evidencia, alternativas y versiones utilizadas.»
S3. «Utilizar una clave de reintento estable y la clave primaria de PostgreSQL para garantizar idempotencia.» «Reutilizar el sellado existente de auditoría, conservando la atomicidad de escritura.»
S4. «Recuperar la copia original ante reintentos idénticos, sin recalcularla.» «Rechazar claves reutilizadas para solicitudes diferentes, sin alterar el registro previo.»
S5. «Ejecutar con PostgreSQL temporal y datos exclusivamente sintéticos»; «Ningún movimiento, regla o asiento modificado.» «TypeScript y pruebas relacionadas.»

## Tasks
T1 | S1–S5 | internal receipt and disposable concurrency proof | implemented locally, no commit; 5/5 synthetic PG checks, TypeScript PASS, 32/32 reader regressions PASS

## Log
L1 — ORDEN — PASO 4: IMPLEMENTAR PREPARED. Rama: `feat/entity-review-workflow`. HEAD esperado: `f3be60cd3b4743aea9e23612b3ccf78e6d6f590f`. Objetivo: implementar y comprobar la persistencia interna de una sugerencia económica preparada, reutilizando `AuditLog` sin modificar el esquema. Dos solicitudes simultáneas idénticas: una emisión. Misma clave con distinto movimiento: conflicto. Fallo durante sellado: rollback completo. Otro escritor de auditoría concurrente: cadena íntegra. Reintento posterior: copia histórica idéntica. Aislamiento entre empresas y destinatarios. No implementar `DELIVERED` ni `PRESENTED`. No implementar correcciones ni retiros. No modificar el importador, motor contable ni interfaz. No crear migraciones. No escribir datos financieros reales. No incluir cambios locales ajenos. No hacer commit, push ni merge.
