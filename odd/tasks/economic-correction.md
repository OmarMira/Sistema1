# Versioned economic explanation correction
Internal human correction only. Base 184f21e; no commit.

## Specs
S1. «Obtener empresa y actor autenticado desde el servidor.» «Exigir la versión exacta que el usuario revisó.» «Verificar que esa versión continúa vigente.» «Validar que la explicación pertenece a la empresa y al ámbito autorizado.»
S2. «Crear una nueva versión con el significado corregido y su motivo.» «Actualizar coherentemente el contenido y la versión vigente.» «Registrar actor, fecha, motivo y vínculo V1 → V2.» «Ejecutar toda la corrección y la auditoría en una única transacción.»
S3. «Mantener V1 como evidencia histórica.» «Impedir que V2 herede permisos de reutilización de V1.»
S4. «Dos correcciones simultáneas sobre V1: solamente una puede confirmarse.» «La segunda debe recibir un conflicto sin sobrescribir la primera.» «Si falla la auditoría, toda la corrección debe revertirse.» «Las emisiones históricas PREPARED, DELIVERED y PRESENTED deben permanecer intactas.» «Una corrección no puede modificar movimientos, reglas ni asientos.»

## Tasks
T1 | S1–S4 | internal correction and disposable PostgreSQL proofs | complete locally; 22/22 PostgreSQL, 32/32 audit regressions, TypeScript PASS; no commit

## Log
L1 — **PRESENTED quedó cerrado correctamente.** Según el informe de desarrollo, la trazabilidad interna de sugerencias económicas ya tiene sus tres etapas implementadas, probadas y confirmadas mediante commits locales.

Mi decisión es **dar por cerrada esta parte y avanzar con la gestión de correcciones, retiros y consulta histórica**.

## **Estado actual de Sistema1**

| Componente                        | Estado      |
| --------------------------------- | ----------- |
| Memoria económica — pasos 1 a 3   | Completados |
| Protección de auditoría           | Completada  |
| `PREPARED`                        | Completado  |
| `DELIVERED`                       | Completado  |
| `PRESENTED`                       | Completado  |
| PostgreSQL descartable            | 18/18 PASS  |
| Regresiones                       | 32/32 PASS  |
| TypeScript                        | PASS        |
| Correcciones, retiros e historial | Pendientes  |

HEAD reportado: `184f21e332f6ef10d6adcb2b9d81889cd5d9dead`. No hubo push, merge ni migraciones.

## **Qué sigue**

Tenemos que completar tres operaciones, sin mezclarlas en una misma implementación:

1. **Corregir conocimiento:** transformar una explicación vigente V1 en V2, conservando la historia y sin heredar automáticamente los permisos.
2. **Retirar conocimiento o permisos:** impedir futuras sugerencias basadas en información retirada, sin borrar las emisiones históricas.
3. **Consultar el historial:** reconstruir exactamente qué se preparó, entregó y presentó, con las versiones originales.

**Empezaría por las correcciones V1 → V2**, porque establecen cómo evoluciona el conocimiento y cómo debe comportarse la memoria cuando un usuario rectifica una explicación.

## **Orden para la IA de desarrollo**

# ORDEN — PASO 4: CORRECCIÓN VERSIONADA DE CONOCIMIENTO ECONÓMICO

**Proyecto:** Sistema1\
**Rama esperada:** `feat/entity-review-workflow`\
**HEAD esperado:** `184f21e332f6ef10d6adcb2b9d81889cd5d9dead`

**Objetivo:** implementar exclusivamente `correctEconomicExplanation()`, conservando el conocimiento anterior y garantizando que una corrección no reutilice autorizaciones antiguas.

### 1. Contrato obligatorio

La operación debe:

1. Obtener empresa y actor autenticado desde el servidor.
2. Exigir la versión exacta que el usuario revisó.
3. Verificar que esa versión continúa vigente.
4. Validar que la explicación pertenece a la empresa y al ámbito autorizado.
5. Crear una nueva versión con el significado corregido y su motivo.
6. Actualizar coherentemente el contenido y la versión vigente.
7. Registrar actor, fecha, motivo y vínculo V1 → V2.
8. Ejecutar toda la corrección y la auditoría en una única transacción.
9. Mantener V1 como evidencia histórica.
10. Impedir que V2 herede permisos de reutilización de V1.

### 2. Concurrencia e integridad

- Dos correcciones simultáneas sobre V1: solamente una puede confirmarse.
- La segunda debe recibir un conflicto sin sobrescribir la primera.
- Si falla la auditoría, toda la corrección debe revertirse.
- Las emisiones históricas PREPARED, DELIVERED y PRESENTED deben permanecer intactas.
- Una corrección no puede modificar movimientos, reglas ni asientos.

### 3. Pruebas sintéticas obligatorias

Usar PostgreSQL descartable.

Comprobar:

- V1 → V2 correctamente versionada.
- V1 conservada y V2 vigente.
- Permisos antiguos no reutilizables para V2.
- Dos correcciones concurrentes: una sola sucesora.
- Fallo de auditoría: rollback completo.
- Otra empresa o actor no autorizado: rechazo.
- PREPARED/DELIVERED/PRESENTED históricos intactos.
- Ninguna escritura contable.
- TypeScript y regresiones pertinentes.

### 4. Restricciones

- No implementar todavía retiros ni consulta histórica.
- No modificar PREPARED, DELIVERED o PRESENTED salvo incompatibilidad bloqueante demostrada.
- No modificar importador, motor de reglas ni interfaz.
- No crear migraciones sin autorización.
- No escribir datos financieros reales.
- No hacer commit, push ni merge.
- No incorporar cambios locales ajenos.

### 5. Punto de recuperación

Al finalizar, informar:

- HEAD, rama e índice.
- Archivos modificados y huellas.
- Pruebas ejecutadas y resultados.
- Evidencia de atomicidad, concurrencia y permisos por versión.
- Riesgos pendientes.
- Próxima acción exacta.

Resultado: `COMPLETADO`, `BLOQUEADO` o `INTERRUMPIDO`.

Detenerse y esperar autorización para el cierre local.

## **Mi evaluación final**

**La IA de desarrollo está cumpliendo correctamente el plan aprobado.** La separación en tareas pequeñas, las pruebas con PostgreSQL descartable y los puntos de recuperación están funcionando.

Cuando terminemos correcciones, retiros y consulta histórica, el núcleo de conocimiento estará mucho más cerca de estar completo.

Después vendrá la integración con el asistente bancario y la capacidad de analizar movimientos nuevos, formular hipótesis y aprender de las confirmaciones del usuario.

**Ese sigue siendo el objetivo: que Sistema1 haga el trabajo de análisis y que vos solamente tengas que confirmar lo que realmente requiere criterio humano.**
