# CR-04 — Suspensión de destinos y replanificación de movilidad

**Proyecto:** DH-04 · International Mobility Application Management System (IMAMS)
**Solicitud:** CR-04 *Destination Suspension and Emergency Mobility Replanning* · prioridad **crítica**
**Oficina solicitante:** Oficina de Relaciones Internacionales y Movilidad · representante: Carolina Andrade, directora
**Versión que responde a la solicitud:** rama `evaluation-4`, tag `evaluation-4` · versión base: tag `evaluation-3`

## 1. La necesidad

La universidad recibe un aviso oficial de riesgo de viaje u operación que afecta uno o varios destinos. La premisa del diseño anterior era que **una oportunidad sigue disponible durante todo el trámite**; con el cambio, una sola decisión sobre una oportunidad afecta a varias solicitudes a la vez, y de forma distinta según la etapa en que esté cada una. El sistema no predice riesgos: recibe el aviso de una fuente institucional autorizada (aquí, registrado por el coordinador a partir de un aviso simulado).

| Situación anterior (Evaluación 3) | Situación que se soporta ahora |
|---|---|
| Cada solicitud avanza por el trámite habitual. | Un aviso sobre una oportunidad, un socio o un período afecta a todas sus solicitudes a la vez. |
| El avance depende solo de revisiones y decisiones individuales. | También depende del estado de la disrupción y de la etapa de cada solicitud afectada. |
| Cambiar de destino sería editar la solicitud. | La alternativa es una solicitud nueva, vinculada a la original y revalidada. |

## 2. Alcance implementado

Todo lo de esta tabla está **implementado y verificado con pruebas automáticas** contra PostgreSQL real; solo la fuente del aviso, el SIS, la pasarela de notificaciones, la identidad y la confirmación del socio están **simulados**.

| Capacidad de la solicitud | Cómo se cumple | Regla |
|---|---|---|
| Registrar la disrupción | `POST /api/v1/disruptions`; alcance por socio, oportunidad y/o período; idempotente por `sourceEventId` | — |
| Clasificarla | `SUSPENDED`, `CANCELLED`, `NOMINATIONS_SUSPENDED`, `VIRTUAL_ONLY`, `DEPARTURE_POSTPONED`, con banderas para solicitudes y nominaciones nuevas | — |
| Identificar afectados | Al registrar se bloquean las oportunidades del alcance y se crea un caso por cada solicitud activa, con su etapa | — |
| Restricción de nominaciones | `409 OPPORTUNITY_SUSPENDED` dentro de la transacción de nominación; `409 APPLICATIONS_SUSPENDED` en el envío si el aviso cierra solicitudes nuevas | BR-01 |
| Pausa de solicitudes | Una solicitud afectada no avanza (revisión, nominación, aceptación) y su oferta no vence mientras espera; nunca se rechaza ni se borra | BR-02 |
| Tratamiento por etapa | Opciones distintas para borrador, en revisión, lista, nominada, admitida y aceptada | BR-03 |
| Opciones del estudiante | Esperar, alternativa, aplazar, virtual o retirarse, según la etapa | BR-03 |
| Alternativa | `POST /applications/{id}/alternatives`: solicitud nueva vinculada, con revisión prioritaria | BR-04 |
| Revalidación | La alternativa pasa por SIS, triaje, aprobación académica, documentos y cupo | BR-05 |
| Comunicación | Un aviso por estudiante; entrega y acuse trazables por estudiante | BR-06 |
| Privacidad | Los estudiantes ven el mensaje público, nunca las notas internas | BR-07 |
| Levantar la suspensión | Nada se reanuda solo: cada caso pasa a revisión y el coordinador lo reanuda tras verificar intención, fechas, documentos, socio y cupo | BR-08 |
| Historia | Cambios de estado con fecha de vigencia, responsable y motivo; auditoría de cada acción | BR-09 |
| Seguimiento operativo | `GET /disruptions` y `GET /disruptions/{id}/summary` | — |

Además, la Evaluación 4 corrige lo que señaló la retroalimentación de la Evaluación 3 (control de documentos antes de nominar, estado del simulador, limitaciones del worker y medición del SIS): ver [`04-respuesta-retroalimentacion-e3.md`](04-respuesta-retroalimentacion-e3.md).

## 3. Fuera del alcance

Como indica la solicitud: predecir riesgos de viaje, emitir visas, comprar viajes, procesar pagos o conectarse a plataformas gubernamentales. Tampoco se implementó: integración real con socios (su confirmación la registra el coordinador), cambio de modalidad o de fechas en el sistema del socio (se registra la opción del estudiante), interfaz gráfica para CR-04 (el frontend sigue siendo un prototipo estático, limitación L-1) y el flujo de cambio material del socio de E2-ADR-010.

## 4. Dónde está cada cosa

| Tema | Documento |
|---|---|
| Qué cambió y qué no, por zona | [`02-analisis-de-impacto.md`](02-analisis-de-impacto.md) |
| Supuestos del equipo y preguntas para la oficina | [`03-clarificaciones-y-supuestos.md`](03-clarificaciones-y-supuestos.md) |
| Retroalimentación de la Evaluación 3 | [`04-respuesta-retroalimentacion-e3.md`](04-respuesta-retroalimentacion-e3.md) |
| Limitaciones y riesgos | [`05-limitaciones-y-riesgos.md`](05-limitaciones-y-riesgos.md) |
| Arquitectura vigente | [`../arquitectura-y-adrs/arquitectura-vigente.md`](../arquitectura-y-adrs/arquitectura-vigente.md) |
| Decisiones (ADRs) | [`../arquitectura-y-adrs/adrs-evaluacion-4.md`](../arquitectura-y-adrs/adrs-evaluacion-4.md) |
| Diagramas | [`../diagramas-y-trazabilidad/diagramas.md`](../diagramas-y-trazabilidad/diagramas.md) |
| Regla → decisión → código → prueba | [`../diagramas-y-trazabilidad/trazabilidad-cr04.md`](../diagramas-y-trazabilidad/trazabilidad-cr04.md) |
