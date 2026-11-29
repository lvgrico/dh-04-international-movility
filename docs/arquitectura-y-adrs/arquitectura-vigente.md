# Arquitectura vigente — versión entregada en la Evaluación 4

**Proyecto:** DH-04 · IMAMS · **Versión:** tag `evaluation-4` (rama `evaluation-4`) · **Base:** tag `evaluation-3`

Este documento describe **lo que está construido y se ejecuta**, no lo que se diseñó. Cuando algo está diseñado pero no construido, o simulado, se dice en la misma línea. Las decisiones están en [`adrs-evaluacion-4.md`](adrs-evaluacion-4.md) y los diagramas en [`../diagramas-y-trazabilidad/diagramas.md`](../diagramas-y-trazabilidad/diagramas.md).

## 1. Resumen

IMAMS sigue siendo un **monolito modular** en TypeScript (Node 22, Express) sobre **PostgreSQL 16**, con un **worker** del mismo código que procesa tareas de fondo. La Evaluación 4 no cambió el estilo: agregó dos módulos (`disruptions`, `documents`), tocó los casos de uso que deben respetar una suspensión y movió el estado del simulador a la base de datos.

| Vista que pide la rúbrica | Dónde está |
|---|---|
| Contexto y contenedores | §2 y §3 · diagrama 1 |
| Componentes (módulos) | §4 · diagrama 2 |
| Comportamiento (estados y secuencias) | §6 · diagramas 3 a 6 |
| Datos y ejecución | §5 y §7 · diagrama 7 |

## 2. Contexto: actores y dependencias externas

| Elemento | Tipo | En esta versión |
|---|---|---|
| Estudiante, asesor, coordinador académico | Actores | Usan la API con usuarios sintéticos |
| Coordinador de movilidad | Actor | Registra avisos, levanta suspensiones y reanuda casos si tiene el permiso `disruption.manage` |
| Fuente institucional del aviso | Externo | **Simulada**: el coordinador registra el aviso con un `sourceEventId` de la fuente |
| SIS (Student Information System) | Externo | **Simulado** (`MockSis`): modos `ok`, `down`, `malformed` |
| Pasarela de notificaciones | Externo | **Simulada** (`SimulatedNotifier`): puede fallar a voluntad |
| Universidad socia | Externo | **Simulada**: su decisión y su confirmación las registra el coordinador |
| Proveedor de identidad institucional | Externo | **Simulado**: `POST /auth/login` con un `subject` sintético, sin contraseña |
| Almacenamiento de documentos | Externo | **Simulado**: se guarda el hash SHA-256 y los metadatos; los bytes se descartan |

Fuera del alcance (lo dice la solicitud): predecir riesgos, visas, viajes, pagos y plataformas gubernamentales.

## 3. Contenedores

| Contenedor | Implementación | Estado E4 | Responsabilidad |
|---|---|---|---|
| API HTTP | `src/main.ts` → `src/http/app.ts` | Modificado | Autenticación simulada, autorización por rol y alcance, casos de uso; errores `application/problem+json` |
| Worker | `src/worker.ts` → `src/application/worker-loop.ts` | Modificado | Cada 2 s: reintenta la elegibilidad pendiente, vence ofertas, entrega el outbox. Nunca dos ciclos a la vez |
| Base de datos | PostgreSQL 16 (`db/schema.sql`, `db/migrations/`) | Modificado | Fuente de verdad. Invariantes en restricciones e índices únicos; auditoría solo de inserción |
| Simuladores | `/sim/*` en la misma API, solo con `ENABLE_SIMULATORS=true` | Modificado | Cambian el modo del SIS y de la pasarela; ejecutan un ciclo del worker. El estado se guarda en `sim_state`, así que la API y el worker independiente ven lo mismo |
| Frontend | `frontend/` (HTML, CSS, JS) | **Sin cambios: prototipo estático** | Pantallas navegables con datos fijos. **No está conectado a la API** y no incluye CR-04 (limitación L-1) |

El frontend se declara como prototipo para no presentar como funcionalidad algo que no lo es. Todo lo de CR-04 se demuestra por la API (`npm run demo:cr04`) y por las pruebas.

## 4. Módulos y dónde vive cada regla

Capas: `domain/` (reglas puras, sin HTTP ni SQL) → `application/` (casos de uso y transacciones) → `infrastructure/` (base de datos y adaptadores) → `http/` (rutas). T-ARCH-01 comprueba que `domain/` no importa nada de afuera; T-ARCH-02, que las rutas no hablan SQL.

| Módulo | Archivo | Estado E4 | Qué contiene |
|---|---|---|---|
| Disrupciones (casos de uso) | `application/disruptions.ts` | **Nuevo** | Registrar, consultar, listar, reporte; opciones, retiro, rechazo de oferta, alternativa, acuse, levantamiento, reanudación; los controles `activeRestriction` y `assertNotOnHold` que usan los demás módulos |
| Disrupciones (reglas) | `domain/disruptions.ts` | **Nuevo** | `stageOf` (etapa de una solicitud), `allowedOptions` (opciones por etapa, BR-03), `handlingAfter` |
| Documentos | `application/documents.ts`, `domain/documents.ts` | **Nuevo** | Versiones, hash, decisión del asesor, vencimiento; la regla pura de vacíos de documentos |
| Solicitudes | `application/applications.ts` | Modificado | El envío respeta `APPLICATIONS_SUSPENDED` y la espera; `/status` muestra el caso y la alternativa sin notas internas |
| Revisión | `application/review.ts` | Modificado | Triaje y decisión académica rechazan una solicitud en espera |
| Nominaciones | `application/nominations.ts` | Modificado | Documentos completos, restricción activa y espera, dentro del candado de la oportunidad |
| Aceptación | `application/acceptance.ts` | Modificado | Nuevo orden de candados (E4-ADR-002); reemplazo de la original al aceptar una alternativa |
| Ofertas | `application/offers.ts` | Modificado | Una oferta en espera no vence |
| Outbox | `application/outbox-worker.ts` | Modificado | Una transacción por evento; guarda `delivered_at` y `last_error` |
| Ciclo del worker | `application/worker-loop.ts` | **Nuevo** | El ciclo real del worker, que también usan las pruebas |
| Estados | `domain/states.ts` | Modificado | Transiciones nuevas para retiro desde borrador y revocación de una aceptación |
| Elegibilidad, autorización, oportunidades | `eligibility-service.ts`, `authz.ts`, `opportunities.ts` | Sin cambios de diseño | — |
| Migraciones | `infrastructure/db/migrate.ts` | Modificado | `--reset` (instalación limpia) y `--upgrade` (migra una base de la E3) |
| Estado del simulador | `infrastructure/adapters/sim-state.ts` | **Nuevo** | `DbSimulatorState` sobre la tabla `sim_state` |

## 5. Interfaces

Todo bajo `/api/v1`, con `Authorization: Bearer <token>`. Errores con código estable (`code`) en `application/problem+json`.

| Endpoint | Quién | Errores propios de E4 |
|---|---|---|
| `POST /disruptions` | Coordinador con `disruption.manage` | 403, 422 sin alcance; 200 `duplicate` si el `sourceEventId` ya existe |
| `GET /disruptions` · `GET /disruptions/{id}` · `GET /disruptions/{id}/summary` | Coordinador | 403 para otros roles (el detalle incluye notas internas) |
| `POST /disruptions/{id}/status-changes` | Coordinador con `disruption.manage` | 403; 409 si ya está levantada |
| `POST /disruptions/{id}/affected-applications/{appId}/resumptions` | Coordinador con `disruption.manage` | 409 `RESUME_BLOCKED` (documentos vencidos, período, cupo, falta confirmación) |
| `POST /disruptions/{id}/affected-applications/{appId}/options` | Estudiante dueño | 409 `OPTION_NOT_ALLOWED` si la opción no corresponde a la etapa |
| `POST /disruptions/{id}/affected-applications/{appId}/acknowledgements` | Estudiante dueño | 404 si no es su caso |
| `POST /applications/{id}/alternatives` | Estudiante dueño | 409 `OPTION_NOT_ALLOWED`, `APPLICATIONS_SUSPENDED`, `OPPORTUNITY_SUSPENDED` |
| `POST /applications/{id}/withdrawals` · `POST /nominations/{id}/declinations` | Estudiante dueño | 409 `INVALID_STATE` |
| `GET` · `POST /applications/{id}/documents` · `POST .../documents/{docId}/decisions` | Estudiante dueño sube; asesor asignado decide | 403, 422 |
| `POST /applications/{id}/nominations` (existente) | Coordinador | Nuevos: 409 `OPPORTUNITY_SUSPENDED`, `APPLICATION_ON_HOLD`; `NOT_NOMINATABLE` por documentos |
| `POST /applications/{id}/submissions`, `/triage`, `/academic-decisions`, `POST /nominations/{id}/acceptances` (existentes) | Igual que en E3 | Nuevo: 409 `APPLICATION_ON_HOLD`; en el envío, `APPLICATIONS_SUSPENDED` |

Las rutas de la E3 conservan su contrato; los 37 tests de la E3 pasan sin modificarse.

## 6. Comportamiento

**Registro del aviso (BR-01, BR-02).** En una transacción: bloquea las oportunidades del alcance, guarda la disrupción y su primer estado, bloquea las solicitudes activas y crea un caso `ON_HOLD` por cada una, con su etapa y su aviso en el outbox. La solicitud conserva su `workflow_state`; la espera vive en el caso.

**Mientras dura (BR-01, BR-02, BR-03).** Las nominaciones nuevas se rechazan dentro del candado de la oportunidad, así que no hay forma de colarse entre el control y la escritura. Una solicitud con caso abierto no avanza y su oferta no vence. El estudiante elige entre las opciones de su etapa.

**Alternativa (BR-04, BR-05).** Es una solicitud nueva, vinculada a la original, que recorre el flujo normal: SIS, triaje, decisión académica, documentos de la nueva oportunidad y cupo. Si se acepta su oferta, la original se retira como `REPLACED_BY_ALTERNATIVE` en la misma transacción.

**Levantamiento y reanudación (BR-08, BR-09).** Levantar reabre la oportunidad para acciones nuevas, pero cada caso abierto pasa a `REVIEW_REQUIRED`. El coordinador lo reanuda cuando confirma la intención del estudiante y al socio, y el sistema verifica documentos, período y cupo. Si reanuda una oferta congelada, le renueva el plazo.

Estados y secuencias: diagramas 3 a 6.

## 7. Datos y ejecución

**Tablas nuevas:** `disruption`, `disruption_status_change`, `affected_application`, `document_version` y `sim_state` (esta última solo para la simulación).
**Columnas nuevas:**
- `opportunity.partner_id`;
- `requirement_version.required_document_types`;
- `application.alternative_of_application_id`, `origin_disruption_id` y `priority_review`;
- `outbox_event.delivered_at` y `last_error`.

Las invariantes nuevas que garantiza la base:
- un solo caso por disrupción y solicitud (clave primaria de `affected_application`);
- `source_event_id` único, de modo que el mismo aviso no se registra dos veces;
- una disrupción siempre tiene alcance (restricción `CHECK`);
- etapas, estados del caso y opciones limitados a sus valores (`CHECK`).

Lo que controla el código (no la base): una sola alternativa en curso por caso (T-ALT-05) y que el historial de `disruption_status_change` solo crezca (ningún caso de uso lo modifica; la auditoría de cada cambio sí es de solo inserción).

**Roles de base de datos:** la API y el worker se conectan como `imams_app`, que no puede modificar ni borrar `audit_event` ni `requirement_version`; `postgres` solo se usa para instalar y migrar. Proteger también `disruption_status_change` con `REVOKE` es una mejora pendiente.

**Migración (E4-ADR-008):** `npm run db:upgrade` aplica `db/migrations/e4-001…e4-003` sobre una base de la E3 sin perder datos; se puede repetir. T-MIG-01 comprueba que el resultado es igual a una instalación limpia.

**Ejecución:** un solo proceso de API más un worker opcional en la misma máquina, PostgreSQL en Docker o local. No hay despliegue en la nube. El worker es opcional para la demostración porque `POST /sim/worker/run` ejecuta un ciclo a pedido.

### 7.1 Orden de candados (E4-ADR-002)

| Operación | Orden |
|---|---|
| Registrar aviso | oportunidades (por id) → solicitudes (por id) |
| Nominar | oportunidad → solicitud |
| Enviar | oportunidad (`FOR SHARE`) → solicitud |
| Aceptar | candado consultivo por estudiante y período → solicitudes del estudiante en ese período (por id) → retiro de la original si es alternativa → aceptación → nominación |
| Retirar, opción, alternativa | solicitud → caso / nominación → aceptación |

Lección de la E4 (T-DIS-13): una consulta que espera un candado ve las demás tablas como estaban antes de esperar. Por eso las nominaciones se leen en una consulta aparte, después de tomar los candados.

## 8. Matriz de autorización (E4)

| Acción | Estudiante | Asesor | Coord. académico | Coordinador | Coordinador + `disruption.manage` |
|---|---|---|---|---|---|
| Registrar aviso | — | — | — | — | ✔ |
| Ver aviso con notas internas, listar, reporte | — | — | — | ✔ | ✔ |
| Levantar suspensión, reanudar caso | — | — | — | — | ✔ |
| Ver su caso (mensaje público) en `/status` | ✔ propio | ✔ asignadas | ✔ su programa | ✔ | ✔ |
| Elegir opción, acusar aviso, pedir alternativa, retirarse, rechazar oferta | ✔ propio | — | — | — | — |
| Subir documento | ✔ propio | — | — | — | — |
| Decidir documento | — | ✔ asignadas | — | — | — |

Por defecto todo está negado. Si un estudiante intenta acceder a algo ajeno, recibe 404 (no se revela que existe); los demás roles reciben 403. Pruebas: T-DIS-07, T-DIS-10, T-LIFT-04, T-ALT-05, T-DOC-04 y la serie T-SEC.

## 9. Matriz de fallos

| Falla | Qué pasa | Qué no pasa | Prueba |
|---|---|---|---|
| SIS caído al enviar | La solicitud queda `PENDING_VALIDATION`; el worker reintenta cada 5 s | No se pierde el envío ni se marca no elegible | T-INT-01, T-INT-04, T-SIM-01 |
| SIS responde datos mal formados | Se trata como indisponible | No se toma como dato | T-INT-02 |
| Pasarela de notificaciones caída | El evento pasa a `RETRY_WAIT` con espera creciente; tras 5 intentos, `DEAD_LETTER`; el error queda en `last_error` | No se deshace la acción de negocio | T-NOT-01 |
| Error inesperado en un aviso | Solo ese evento falla; los demás se entregan | No se duplican ni se pierden los otros | T-NOT-02 |
| Aviso registrado dos veces | Respuesta 200 `duplicate` | No hay segunda disrupción, casos ni avisos | T-DIS-09 |
| Nominación o aceptación compitiendo con el aviso | Una espera a la otra; cada intento tiene un resultado coherente | No hay bloqueo mutuo (deadlock) ni etapa equivocada | T-DIS-12, T-DIS-13 |
| Aceptar la alternativa mientras se retira la original | Una sola de las dos gana | No quedan dos movilidades ni un cupo perdido | T-ALT-06 |
| Alternativa sin cupo | 409 `QUOTA_EXCEEDED` | La original no se toca | T-ALT-03 |
| Reanudar con documentos vencidos o sin cupo | 409 `RESUME_BLOCKED`, con la lista de problemas | El caso sigue en revisión | T-LIFT-02 |
| Worker independiente y API con distinto estado del simulador (observación de la E3) | Ambos leen `sim_state` | — | T-SIM-01, T-SIM-02 |

## 10. Escenarios de calidad

| Escenario | Estado | Evidencia |
|---|---|---|
| QS-01 Cupo bajo concurrencia | Verificado (100 intentos) | T-QUO, `evidence/test-run.md` |
| QS-03 Caída del SIS, validación en ≤ 60 s | **Medido** (cerrado en E4) | T-INT-04, `evidence/sis-recovery.md` |
| QS-04 Auditoría | Verificado, ahora incluye CR-04 | T-AUD, T-DIS-03 |
| QS-05 Control de acceso | Verificado, con el permiso nuevo | T-SEC, T-DIS-10, T-LIFT-04 |
| QS-07 Falla de notificaciones | Verificado, ahora por evento | T-NOT-01, T-NOT-02 |
| QS-08 Una sola aceptación por período | Verificado (50 intentos), también con alternativas | T-ACC, T-ALT-04, T-ALT-06 |

Las cifras de `evidence/` se generan con `npm run evidence:tests` y `npm run measure:sis` sobre la versión entregada; cada archivo registra el commit, la fecha, el entorno y la persona responsable.
