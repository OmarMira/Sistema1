# Simplify bank activity page
Branch: feat/bank-activity-tabs; delivery: ask-on-risk (forecast ~350 authored lines); runner: focused Vitest with isolated no-database config, plus applicable checks.

## Specs
S1. «cuatro pestañas, con nombres cotidianos»: «Resumen», «Movimientos», «Gráficos», «Resumen mensual».
S2. «La pestaña Resumen tiene que permitir entender la cuenta en menos de un minuto»; «¿con cuánto empezamos, cuánto entró, cuánto salió y cuánto quedó?»; «175 movimientos sin clasificar y 302 pendientes de conciliación»; «Ver movimientos» (examples use actual loaded data).
S3. «Cuenta y año deberían afectar a toda la página»; «Los filtros de movimientos deberían estar claramente identificados y mostrar cuándo están activos»; «Los saldos del extracto deben seguir identificados como saldos de la cuenta y el período completo, aunque se filtren movimientos».
S4. «Lista de movimientos con fecha, descripción, entrada o salida, clasificación y estado»; «Acceso rápido a “Sin clasificar” y “Pendientes de conciliación”»; «Exportación de los movimientos que se están viendo».
S5. «No mostraría los once gráficos todos juntos. Empezaría con los dos más fáciles de entender»; «Entradas y salidas por mes»; «Evolución del saldo bancario»; «un selector para ver otros análisis»; «No eliminaría información sin comprobar primero qué aporta cada gráfico».
S6. «Resumen mensual»: «la tabla de enero a diciembre» y «Exportar resumen mensual»; «La advertencia de que esto no es una ganancia ni una declaración fiscal debe seguir visible».
S7. «manteniendo la diferencia entre saldos bancarios y movimientos filtrados»; «No es un estado de ganancias ni una declaración fiscal.»; «El resumen mensual usa todos los movimientos de la cuenta y el año, sin filtros, y solo se habilita cuando se pueden comprobar los saldos».
S8. «recuerda siempre que nunca hay que harcodear nada dentro del codigo. es muy importante eso».

## Tasks
- [x] T1 (S1-S4,S6-S8) inline: tab navigation, summary, filters, movement list and exports; job-21 focused 4/4 and component 11/11, commit pending.
- [x] T2 (S5) inline: group existing graphs behind an accessible selector while preserving all analyses; job-21 component 11/11, commit pending.
- [ ] T3 (S1-S8) inline: review and close work unit; job-21 focused 4/4, component 11/11, isolated suite 480/480, typecheck passed; visual browser proof not yet obtained.

## Log
L1: «bueno empeza a corregir esa pagina segun me lo acabas de explicar»
L2: Prior approved proposal is quoted in S1-S7. Preserve unrelated password-recovery changes in the dirty worktree; no real database, credentials, or backups. Existing chart/table logic and CSV exports must remain unchanged. Component suite default config runs db push; use an isolated configuration with envDir false and no global setup for mock-only component tests.
L3: «recuerda siempre que nunca hay que harcodear nada dentro del codigo. es muy importante eso»
L4: RED job-15: 2/2 new navigation tests failed because tabs did not yet exist, exit 1. GREEN job-17: 2/2 focused tests and typecheck passed. Job-18: legacy component tests 7 failed / 4 passed due to former single-page queries; adapted assertions to navigate the new tabs. Job-21: focused 4/4, component 11/11, full isolated bootstrap suite 480/480 and typecheck passed. No application DB was accessed. No real-data browser proof obtained.
