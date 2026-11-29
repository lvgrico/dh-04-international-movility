# Análisis de impacto — CR-04 y correcciones de la Evaluación 3

**Base:** tag `evaluation-3` (37 pruebas). **Resultado:** rama `evaluation-4` (76 pruebas). Cada fila dice qué había, qué cambió y dónde está la evidencia. Clasificación: **Nuevo**, **Modificado**, **Reutilizado sin cambios**, **Pendiente**.

## 1. Proceso y estados

| Elemento | Base anterior | Cambio | Clase | Evidencia |
|---|---|---|---|---|
| Estado de la solicitud (`workflow_state`) | Máquina de estados de la E2/E3 | **No se agregan estados.** La suspensión se modela aparte; solo se habilitan `DRAFT → WITHDRAWN` y la revocación de una nominación `ACCEPTED` | Modificado (mínimo) | T-STATE-01, T-DIS-03 |
| Caso de disrupción | No existía | Máquina propia: `ON_HOLD → OPTION_RECORDED → REVIEW_REQUIRED → RESOLVED` | Nuevo | T-DIS-04..06, T-LIFT-01..02 |
| Estado de la disrupción | No existía | `ACTIVE → LIFTED`, con historial | Nuevo | T-LIFT-01 |
| Nominación | Requisitos: `READY_FOR_NOMINATION` + cupo | + documentos aceptados + sin restricción activa + solicitud no en espera | Modificado | T-DOC-01, T-DIS-02, T-DIS-11 |
| Envío | Período abierto + declaración | + sin restricción de solicitudes nuevas + no en espera | Modificado | T-DIS-02 |
| Revisión (triaje, decisión académica) | Por rol y alcance | + no en espera | Modificado | T-DIS-05 |
| Aceptación | Una por período (índice único) | + no en espera; aceptar una alternativa reemplaza a la original en la misma transacción | Modificado | T-DIS-05, T-ALT-04 |
| Vencimiento de ofertas (worker) | Vence toda oferta `ADMITTED` pasada de plazo | No vence una oferta en espera; al reanudar se renueva el plazo | Modificado | T-DIS-05, T-LIFT-03 |
| Retiro y rechazo de oferta | Diseñados, no construidos | Implementados; liberan cupo y aceptación | Nuevo | T-WDR-01..02 |

## 2. Dominio y datos

| Elemento | Base anterior | Cambio | Clase | Evidencia |
|---|---|---|---|---|
| `disruption`, `disruption_status_change`, `affected_application` | — | Tablas nuevas; el caso guarda etapa, opción, aviso, acuse y revisión | Nuevo | T-DIS-01, T-ACK-01, T-LIFT-02 |
| `opportunity.partner_id` | No existía (solo `destination` en texto) | Columna nueva para el alcance por socio | Nuevo | T-DIS-01 |
| `application` | — | `alternative_of_application_id`, `origin_disruption_id`, `priority_review` | Modificado | T-ALT-01 |
| `document_version`, `requirement_version.required_document_types` | Sin módulo de documentos (L-3) | Versiones inmutables, solo metadatos | Nuevo | T-DOC-00..05 |
| `outbox_event` | Estado del envío | + `delivered_at`, `last_error` por destinatario | Modificado | T-NOT-02, T-ACK-01 |
| `sim_state` | Interruptores del simulador en memoria de cada proceso (L-8) | Tabla compartida, solo simulación | Nuevo | T-SIM-01..02 |
| Historia de la solicitud original | — | Nunca se sobrescribe; la alternativa se vincula; al reemplazarla queda `WITHDRAWN` con motivo `REPLACED_BY_ALTERNATIVE` | Nuevo | T-ALT-01, T-ALT-04 |
| `audit_event` | Append-only para el rol de la app | Reutilizado para todas las acciones nuevas (`target_type = 'disruption'` / `'document'`) | Reutilizado sin cambios | T-AUD-01 |

**Adaptación de datos previos** (`npm run db:upgrade`, migraciones `db/migrations/e4-001…003`): una base de la E3 con datos se actualiza sin perderlos. Las oportunidades publicadas quedan **sin documentos requeridos** (agregarlos sería un cambio material, E2-ADR-010); las solicitudes, nominaciones, aceptaciones y auditoría no se tocan; ninguna solicitud queda afectada hasta que se registre un aviso; se asigna el socio de las oportunidades sintéticas del seed. Verificado por T-MIG-01: base E3 + migraciones (dos veces) = mismos datos y **la misma estructura que una instalación nueva**.

## 3. Arquitectura y módulos

| Componente (`src/application/`) | Base anterior | Cambio | Clase |
|---|---|---|---|
| `disruptions.ts` | — | Registro del aviso, casos, opciones, alternativas, retiro, rechazo de oferta, acuse, levantamiento, reanudación, reporte | Nuevo |
| `documents.ts` + `domain/documents.ts` | — | Módulo mínimo de documentos y regla pura de vacíos | Nuevo |
| `domain/disruptions.ts` | — | Reglas puras: etapa, opciones por etapa, estado tras una opción | Nuevo |
| `nominations.ts` | Cupo con candado de oportunidad | + documentos, restricción y espera dentro del mismo candado | Modificado |
| `applications.ts` | Borrador, envío, estado | + restricción y espera; `/status` muestra caso, alternativas y documentos | Modificado |
| `acceptance.ts` | Insert primero (E3-ADR-003) | Candado consultivo por estudiante y período → solicitudes → reemplazo de la original → insert → nominación | Modificado |
| `review.ts` | Triaje y decisión académica | + no en espera | Modificado |
| `offers.ts` | Vencimiento por el worker | + excluye ofertas en espera | Modificado |
| `outbox-worker.ts` | 50 eventos en una transacción | Una transacción por evento; guarda hora y error | Modificado |
| `worker-loop.ts`, `worker.ts` | Ciclo dentro de `worker.ts` | Ciclo extraído y reutilizado por la prueba de tiempo | Modificado |
| `eligibility-service.ts`, `authz.ts`, `opportunities.ts` (salvo campos nuevos), `deps.ts` | — | Sin cambios de comportamiento | Reutilizado sin cambios |
| Estilo: monolito modular + worker + PostgreSQL (E2-ADR-002) | — | Se mantiene; no se agregan servicios, brokers ni frameworks | Reutilizado sin cambios |

## 4. Interfaces e integración

| Elemento | Cambio | Clase |
|---|---|---|
| API de disrupciones | 9 endpoints nuevos bajo `/api/v1/disruptions` y `/applications/{id}/alternatives`, `/withdrawals`, `/nominations/{id}/declinations` | Nuevo |
| API de documentos | 3 endpoints bajo `/applications/{id}/documents` | Nuevo |
| Errores | `OPPORTUNITY_SUSPENDED`, `APPLICATIONS_SUSPENDED`, `APPLICATION_ON_HOLD`, `OPTION_NOT_ALLOWED`, `RESUME_BLOCKED` (409) | Nuevo |
| `GET /applications/{id}/status` | + `documents`, `disruption`, `alternativeOf`, `alternatives`, `priorityReview` | Modificado |
| Fuente del aviso | Simulada: el coordinador registra el JSON del aviso oficial | Nuevo (simulado) |
| SIS | Las alternativas vuelven a consultarlo; estado del simulador compartido | Reutilizado / modificado |
| Notificaciones | Un aviso por estudiante con resultado de entrega; fallo de un aviso aislado | Modificado |
| Socio | Su confirmación se registra al reanudar; sin integración real | Pendiente (simulado) |

## 5. Seguridad y privacidad

| Recurso | Quién puede | Clase | Evidencia |
|---|---|---|---|
| Registrar, levantar, reanudar | Coordinador con el permiso nuevo `disruption.manage` | Nuevo | T-DIS-10, T-LIFT-04 |
| Ver una disrupción (incluye notas internas) y su reporte | Coordinador | Nuevo | T-DIS-07, T-REP-01 |
| Opciones, alternativa, acuse, retiro | Solo el estudiante dueño de la solicitud (otro estudiante: 404) | Nuevo | T-DIS-04, T-ACK-01, T-ALT-05 |
| Revisar documentos | Asesor asignado a la oportunidad | Nuevo | T-DOC-04 |
| Notas internas y evaluación de riesgo | Nunca en `/status` ni en los avisos al estudiante | Nuevo | T-DIS-07 |
| Contenido de los archivos | No se guarda (solo hash SHA-256) | Nuevo | T-DOC-02 |

## 6. Verificación

76 pruebas automáticas (37 de la E3, sin cambios, más 39 nuevas), PostgreSQL real y HTTP real. Las pruebas de concurrencia repiten cada carrera N veces (`QUOTA_TRIALS`, `ACCEPT_TRIALS`, `DIS_TRIALS`, `ALT_TRIALS`). Cada regla nueva se comprobó también **al revés**: se desactivó la regla y la prueba falló, y se restauró. Evidencia en `evidence/` (`npm run evidence:tests`, `npm run measure:sis`) y demo guiada `npm run demo:cr04`.

## 7. Despliegue y ejecución

Sin cambios de infraestructura: los mismos procesos (API y worker), la misma base PostgreSQL 16 y el mismo `docker-compose.yml`. Nuevos comandos: `db:upgrade`, `demo:cr04`, `measure:sis`, `evidence:tests`.

## 8. Gestión

ADRs nuevos E4-ADR-001 a E4-ADR-008 y revisión de los anteriores en [`../arquitectura-y-adrs/adrs-evaluacion-4.md`](../arquitectura-y-adrs/adrs-evaluacion-4.md). Supuestos en [`03-clarificaciones-y-supuestos.md`](03-clarificaciones-y-supuestos.md); limitaciones y riesgos en [`05-limitaciones-y-riesgos.md`](05-limitaciones-y-riesgos.md).

**Pendiente:** interfaz gráfica de CR-04 (L-1), integración real con socios, flujo de cambio material del socio (E2-ADR-010) y su interacción con una suspensión (CL-037).
