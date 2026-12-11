# Economic meaning suggestions
Base: 7881fd6. Step 3 only; no delivery, UI or persistence of suggestions.

## Specs
S1. «Un movimiento compatible recibe una sugerencia explicada.»
S2. «Una devolución en dirección contraria queda excluida.» «Un movimiento ambiguo permanece pendiente.»
S3. «Dos conocimientos incompatibles producen un conflicto visible, no una decisión automática.»
S4. «Ninguna sugerencia crea reglas, clasifica movimientos ni genera asientos.» «reutilizar exactamente los contratos del paso 2, sin inventar un segundo formato de memoria ni agregar otro motor de reglas.»

## Tasks
T1. S1–S4 implemented; parent ran 5/5 Step 3 and 7/7 Step 2 synthetic PostgreSQL tests (exit 0); worker typecheck passed. No observed RED. Independent verifier traced source but could not run independent probes on the uncommitted candidate. Formal verification pending; no commit.

## Log
L1. «**Paso 2 cerrado correctamente.** La IA de desarrollo cumplió la orden y guardó exclusivamente los tres archivos autorizados.

| Control                 | Resultado                     |
| ----------------------- | ----------------------------- |
| Commit local            | `7881fd6`                     |
| Parent                  | `f905878` (paso 1)            |
| Rama                    | `feat/entity-review-workflow` |
| Archivos incluidos      | 3 de 3                        |
| Verificación del parche | PASS                          |
| Push / merge            | No realizados                 |
| Pasos 3 y 4             | No iniciados                  |

**Mi decisión: PASO 2 COMPLETADO.**

Ya tenemos dos capacidades implementadas y separadas:

1. **Paso 1:** la memoria distingue los tipos de conocimiento sin confundir una explicación económica con una clasificación contable.
2. **Paso 2:** el usuario puede confirmar qué representaron determinados movimientos y autorizar por separado que esa explicación sirva para sugerencias futuras.

### **Qué corresponde ahora**

El **paso 3** es recuperar ese conocimiento y mostrar sugerencias sobre movimientos nuevos.

El comportamiento esperado sería:

- Un movimiento compatible recibe una sugerencia explicada.
- Una devolución en dirección contraria queda excluida.
- Un movimiento ambiguo permanece pendiente.
- Dos conocimientos incompatibles producen un conflicto visible, no una decisión automática.
- Ninguna sugerencia crea reglas, clasifica movimientos ni genera asientos.

**Antes de implementarlo, exigiría reutilizar exactamente los contratos del paso 2**, sin inventar un segundo formato de memoria ni agregar otro motor de reglas.

El próximo alcance puede autorizarse de manera independiente: implementar `suggestEconomicMeaning()` como operación exclusivamente de lectura, con pruebas sintéticas de aislamiento por empresa, cuenta, dirección, evidencia y conflictos.

**Conclusión:** los pasos 1 y 2 están cerrados. Podemos avanzar hacia el paso 3 sin reconstruir lo existente ni comprometer el comportamiento contable de Sistema1.»
L2. «Sí, implementar solo el paso 3»; sin UI, commit ni push.
