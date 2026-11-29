# Trazabilidad CR-04 — regla → decisión → código → interfaz → prueba

Cada fila se puede seguir de punta a punta: la regla de la solicitud, la decisión que la sostiene, dónde está en el código, cómo se ve desde afuera y qué prueba falla si se rompe. Las rutas de código son relativas a `src/`; los endpoints, a `/api/v1`.

**Cómo comprobar que las pruebas protegen la regla:** durante el desarrollo se desactivó cada control nuevo (por ejemplo, el `activeRestriction` de `nominate`) y se confirmó que su prueba fallaba antes de restaurarlo. Ninguna de esas modificaciones quedó en el repositorio.

## 1. Reglas de la solicitud

| Regla | Decisión | Código | Interfaz y errores | Pruebas |
|---|---|---|---|---|
| **BR-01** No se nomina en una oportunidad suspendida | E4-ADR-001, E4-ADR-002 | `application/disruptions.ts` · `activeRestriction`; `application/nominations.ts` · `nominate` (dentro del candado de la oportunidad); `application/applications.ts` · `submitApplication` | `POST /applications/{id}/nominations` → 409 `OPPORTUNITY_SUSPENDED`; envío → 409 `APPLICATIONS_SUSPENDED` si el aviso cierra solicitudes nuevas | T-DIS-02, T-DIS-11, T-DIS-12 |
| **BR-02** Una solicitud afectada no se rechaza ni se borra; queda en espera | E4-ADR-001 | `registerDisruption` crea `affected_application`; `assertNotOnHold` en `review.ts`, `nominations.ts`, `acceptance.ts`, `applications.ts`; `application/offers.ts` · `expireOffers` excluye las ofertas en espera | 409 `APPLICATION_ON_HOLD`; `GET /applications/{id}/status` → `disruption` | T-DIS-01, T-DIS-03, T-DIS-05, T-DIS-08, T-DIS-13 |
| **BR-03** Tratamiento y opciones según la etapa | E4-ADR-001 | `domain/disruptions.ts` · `stageOf`, `allowedOptions`, `handlingAfter`; `recordStudentOption`, `withdrawApplication`, `declineOffer` | `POST /disruptions/{id}/affected-applications/{appId}/options` → 409 `OPTION_NOT_ALLOWED`; `POST /applications/{id}/withdrawals`; `POST /nominations/{id}/declinations` | T-DIS-00, T-DIS-04, T-DIS-06, T-WDR-01, T-WDR-02 |
| **BR-04** La alternativa es una solicitud nueva vinculada a la original | E4-ADR-003 | `createAlternative`; columnas `alternative_of_application_id`, `origin_disruption_id`, `priority_review`; `acceptance.ts` · `acceptOffer` retira la original (`REPLACED_BY_ALTERNATIVE`) | `POST /applications/{id}/alternatives` → 201; `/status` muestra el vínculo | T-ALT-01, T-ALT-04, T-ALT-05, T-ALT-06 |
| **BR-05** La alternativa se revalida: elegibilidad, documentos, cupo | E4-ADR-003, E4-ADR-006 | Flujo normal sin atajos: `submitApplication` (SIS), `triage`, `academicDecision`, `nominate` (documentos y cupo) | 409 `QUOTA_EXCEEDED`, `NOT_NOMINATABLE` | T-ALT-02, T-ALT-03 |
| **BR-06** Cada estudiante recibe su aviso; entrega y acuse trazables | E4-ADR-004 | `registerDisruption` crea un evento por estudiante (`notice_event_id`); `outbox-worker.ts` · `processOutbox` (una transacción por evento, `delivered_at`, `last_error`); `acknowledgeNotice` | `POST .../acknowledgements`; `GET /disruptions/{id}` y `/summary` → entrega y acuse por estudiante | T-ACK-01, T-NOT-02, T-REP-01 |
| **BR-07** Los estudiantes no ven las notas internas | E4-ADR-001 | `studentDisruptionView` (solo `student_message`); `getDisruption` exige coordinador; el aviso del outbox lleva solo el mensaje público | `GET /disruptions/{id}` → 403 para estudiantes | T-DIS-07 |
| **BR-08** Al levantar, nada se reanuda solo; se revisa antes | E4-ADR-005 | `liftDisruption` (casos → `REVIEW_REQUIRED`); `resumeCase` (intención, socio, documentos, período, cupo; renueva el plazo de la oferta) | `POST /disruptions/{id}/status-changes`; `POST .../resumptions` → 409 `RESUME_BLOCKED` | T-LIFT-01, T-LIFT-02, T-LIFT-03, T-DOC-03 |
| **BR-09** Historia con fecha de vigencia, responsable y motivo | E4-ADR-001, E4-ADR-005 | Tabla `disruption_status_change`; `appendAudit` en cada acción de CR-04 | `GET /disruptions/{id}` → `statusChanges`; `GET /applications/{id}/audit` | T-LIFT-01, T-DIS-03 |

## 2. Requisitos operativos de la solicitud

| Requisito | Código | Interfaz | Pruebas |
|---|---|---|---|
| Registrar el aviso una sola vez (idempotencia por `sourceEventId`) | `registerDisruption`; `UNIQUE (source_event_id)` | `POST /disruptions` → 200 `duplicate` | T-DIS-09 |
| Solo un coordinador autorizado gestiona disrupciones | `requireManager` (rol + permiso `disruption.manage`) | 403 `ACTION_FORBIDDEN` | T-DIS-10, T-LIFT-04 |
| Seguimiento operativo | `disruptionReport`, `listDisruptions` | `GET /disruptions`, `GET /disruptions/{id}/summary` | T-REP-01 |
| Compatibilidad con los datos existentes | `db/migrations/e4-001…e4-003`, `infrastructure/db/migrate.ts --upgrade` | `npm run db:upgrade` | T-MIG-01 |
| Lo que no está en el alcance sigue igual | Rutas y casos de uso de la E3 sin cambios de contrato | — | Los 37 tests de la E3 sin modificar, T-DIS-08, T-DOC-05 |

## 3. Observaciones de la Evaluación 3

| Observación | Decisión | Código | Pruebas o evidencia |
|---|---|---|---|
| Falta el control de documentos antes de nominar (L-3) | E4-ADR-006 | `application/documents.ts`, `domain/documents.ts`, control en `nominate` | T-DOC-00 … T-DOC-05 |
| Medir el objetivo de 60 s del SIS (L-7) | — | `scripts/measure-sis-recovery.ts`; worker real `worker-loop.ts` | T-INT-04, `evidence/sis-recovery.md` |
| Limitaciones del worker: un lote en una transacción (L-6) | E4-ADR-004 | `outbox-worker.ts` | T-NOT-02 |
| El worker y la demo tenían estados de simulador distintos (L-8) | E4-ADR-007 | `infrastructure/adapters/sim-state.ts`, tabla `sim_state` | T-SIM-01, T-SIM-02 |
| El frontend es un prototipo estático (L-1) | Se declara, no se oculta | `frontend/` sin cambios | Ver `../cambio-e-impacto/05-limitaciones-y-riesgos.md` |
| Entregar en .zip | — | — | Entrega en `.zip` |

## 4. Pruebas nuevas por archivo

| Archivo | Pruebas |
|---|---|
| `tests/documents.test.ts` | T-DOC-00 … T-DOC-05 |
| `tests/simulators.test.ts` | T-SIM-01, T-SIM-02, T-INT-04 |
| `tests/disruption.test.ts` | T-DIS-00 … T-DIS-13, T-WDR-01, T-WDR-02 |
| `tests/alternatives.test.ts` | T-ALT-01 … T-ALT-06 |
| `tests/lifting.test.ts` | T-ACK-01, T-LIFT-01 … T-LIFT-04, T-NOT-02, T-REP-01 |
| `tests/migration.test.ts` | T-MIG-01 |

Total: **76 pruebas** (37 de la E3 sin modificar y 39 nuevas). Resultado de la última corrida: `evidence/test-run.md`.
