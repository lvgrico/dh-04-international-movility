# Limitaciones y riesgos — Evaluación 4

Clasificación: **implementado**, **simulado**, **diseñado**, **pendiente**. Un resultado planeado no se presenta como ejecutado.

## 1. Limitaciones de la Evaluación 3: estado actual

| ID | Limitación | Estado en la E4 |
|---|---|---|
| L-1 | El frontend es un prototipo estático, sin conexión con la API | **Abierta, declarada.** CR-04 se demuestra por API (`demo:cr04`) y pruebas |
| L-2 | Login sin contraseña, sin expiración de token ni CSRF | Abierta (identidad simulada, E3-ADR-005) |
| L-3 | La nominación no revisaba documentos | **Cerrada** (almacén de archivos simulado) |
| L-4 | Las pruebas de concurrencia son una muestra, no una prueba formal | Abierta; las carreras nuevas también son configurables (`DIS_TRIALS`, `ALT_TRIALS`) |
| L-5 | `row_version` no se usa para concurrencia optimista | Abierta |
| L-6 | El outbox compartía una transacción para 50 eventos | **Cerrada**: una transacción por evento. Residual: la fila queda bloqueada mientras se llama a la pasarela |
| L-7 | Objetivo de 60 s del SIS sin medir | **Cerrada**: T-INT-04 y `evidence/sis-recovery.md` |
| L-8 | El worker independiente no veía los interruptores del simulador | **Cerrada**: estado compartido en `sim_state` |
| L-9 | Sin pruebas de carga | Abierta, fuera del alcance |

## 2. Limitaciones nuevas de la Evaluación 4

| ID | Limitación | Consecuencia | Siguiente paso |
|---|---|---|---|
| L-E4-01 | La confirmación del socio la registra el coordinador; no hay integración | El sistema confía en lo que registra el coordinador | Integración o formulario del socio |
| L-E4-02 | La fuente del aviso es simulada (el coordinador registra el JSON) | No se valida la autenticidad del aviso | Conectar la fuente institucional |
| L-E4-03 | Las opciones `POSTPONE` y `VIRTUAL` se registran pero no cambian fechas ni modalidad | El cambio real lo coordina la oficina fuera del sistema | Modelar fecha de salida y modalidad |
| L-E4-04 | Sin interfaz gráfica para CR-04 (ver L-1) | La oficina usa la API | Pantallas de caso y de reporte |
| L-E4-05 | Las solicitudes creadas después del aviso no quedan afectadas (CL-038) | Una solicitud nueva en una oportunidad que sigue aceptando solicitudes no se pausa | Recalcular afectados al crear |
| L-E4-06 | El flujo de cambio material del socio (E2-ADR-010) sigue sin implementar | No se sabe cómo interactúa con una suspensión (CL-037) | Implementar E2-ADR-010 |
| L-E4-07 | El documento solo guarda metadatos; el archivo no se almacena | No se puede descargar el documento | Almacén de objetos (E2-ADR-008) |
| L-E4-08 | La migración se probó desde una base E3 con la forma del seed | Otras bases E3 podrían tener datos no previstos | Probar con una copia real anonimizada |
| L-E4-09 | El historial `disruption_status_change` es de solo inserción por diseño del código, no por permisos: el rol `imams_app` podría modificarlo | Un error de programación podría alterar la historia de BR-09 (la auditoría de cada cambio sí está protegida) | `REVOKE UPDATE, DELETE` sobre la tabla, como en `audit_event` |

## 3. Riesgos

| ID | Riesgo | Probabilidad / impacto | Mitigación |
|---|---|---|---|
| R-E4-01 | El orden de candados crece con cada comando nuevo y puede reintroducir bloqueos mutuos | Media / alta | Orden escrito en E4-ADR-002 y en `acceptance.ts` / `disruptions.ts`; T-ACC-01, T-QUO-01, T-DIS-12/13 y T-ALT-06 se corren en cada cambio |
| R-E4-02 | La oficina no confirma los supuestos CL-027 a CL-043 | Media / media | Están aislados (tabla de opciones, `resumeCase`); cambiarlos no toca la estructura |
| R-E4-03 | Un aviso registrado con un alcance equivocado pausa solicitudes que no debía | Baja / alta | Se puede levantar y reanudar caso por caso; todo queda auditado |
| R-E4-04 | La evidencia se mezcla entre versiones | Baja / media | Los scripts de evidencia escriben el commit; se generan sobre el tag `evaluation-4` |
