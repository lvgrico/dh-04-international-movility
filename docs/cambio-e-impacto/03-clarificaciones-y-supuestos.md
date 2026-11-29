# Clarificaciones y supuestos — Evaluación 4

La solicitud CR-04 deja varias decisiones de negocio abiertas (§5.8 de la guía). El equipo no inventó respuestas del cliente: cada punto es un **supuesto del equipo**, ya aplicado en el código, **pendiente de confirmar con la Oficina de Relaciones Internacionales y Movilidad** (Carolina Andrade). La numeración continúa la del workbook de la Evaluación 1 (CL-026 se usó en la Evaluación 3). Esta tabla reemplaza la revisión 1.2 del workbook para la Evaluación 4.

| ID | Pregunta | Supuesto aplicado | Impacto si la oficina decide otra cosa | Dónde está |
|---|---|---|---|---|
| CL-027 | ¿Quién emite y quién levanta una suspensión? | Un coordinador con el permiso `disruption.manage` (seed: `coord-01`, `coord-senior`) | Cambiar a quién se da el permiso; sin cambio de código | `requireManager` en `disruptions.ts` |
| CL-028 | ¿Qué pasa con los cupos ya usados? | Una nominación activa **conserva su cupo** durante la suspensión; se libera solo si el estudiante se retira, rechaza la oferta o acepta una alternativa | Liberar cupos al suspender exigiría revocar nominaciones al registrar | `withdrawLocked`, T-DIS-06 |
| CL-029 | ¿Qué opciones tiene cada etapa? | Borrador, en revisión y lista: esperar, alternativa, retirarse. Nominada: además aplazar. Admitida o aceptada: además virtual | Una tabla en `domain/disruptions.ts` (`allowedOptions`) | T-DIS-00, T-DIS-04 |
| CL-030 | ¿Se congela el plazo de la oferta? | Sí: no vence mientras espera y, al reanudar, recibe de nuevo el plazo completo (`OFFER_WINDOW_DAYS`) | Ajustar `resumeCase` | T-DIS-05, T-LIFT-03 |
| CL-031 | ¿Se puede aceptar una oferta de una oportunidad suspendida? | No, mientras el caso esté abierto (`APPLICATION_ON_HOLD`) | Quitar la revisión de espera en `acceptOffer` | T-DIS-05, T-DIS-13 |
| CL-032 | ¿Quién autoriza una alternativa? | No hay autorización aparte: la alternativa pasa por el flujo normal (asesor, coordinador académico, coordinador de movilidad) con **revisión prioritaria** | Agregar un paso de aprobación | T-ALT-01..03 |
| CL-033 | ¿Qué pasa con avisos de alcances superpuestos? | Cada aviso crea su propio caso; la solicitud sigue en espera mientras tenga **algún** caso abierto; la restricción aplica si **algún** aviso activo la impone | — | `activeHold`, `activeRestriction` |
| CL-034 | ¿Qué es un acuse válido? | Una acción del propio estudiante en el sistema; un envío entregado no es acuse; se conserva el primer acuse | Otro medio de acuse (correo, firma) | T-ACK-01 |
| CL-035 | ¿Qué comunicación requiere el socio? | El coordinador registra la confirmación del socio al reanudar un caso; no hay integración | Integración con el socio | `resumeCase`, T-LIFT-02 |
| CL-036 | Una sola aceptación por período (E2-ADR-011) frente a una alternativa | Aceptar la alternativa **reemplaza siempre** a la original (aunque sea de otro período): se retira con motivo `REPLACED_BY_ALTERNATIVE` y se liberan su cupo y su aceptación | Conservar la original si es de otro período | T-ALT-04 |
| CL-037 | ¿Qué pasa si llega un cambio material del socio (E2-ADR-010) durante una suspensión? | **Sin resolver**: el flujo de cambio material no está implementado | Diseñar la interacción cuando se implemente E2-ADR-010 | Pendiente |
| CL-038 | ¿Las solicitudes creadas después del aviso quedan afectadas? | No: el aviso afecta a las que existen al registrarlo; las nuevas quedan sujetas a la restricción (si el aviso cierra solicitudes, no se pueden enviar) | Recalcular afectados al crear solicitudes | `registerDisruption` |
| CL-039 | ¿Una solicitud afectada puede avanzar si el aviso permite nominar? | No: no avanza hasta que se resuelva su caso | Permitir avance según el tipo de aviso | T-DIS-11 |
| CL-040 | Documentos | Las oportunidades ya publicadas quedan sin documentos requeridos; el vencimiento se compara con la fecha de la nominación (no hay fecha de inicio de movilidad); no se aceptan documentos ya vencidos | Agregar fecha de inicio de movilidad | T-DOC-03, T-DOC-04 |
| CL-041 | Oportunidades sin socio conocido al migrar | Quedan con `partner_id` vacío; un aviso por socio no las alcanza, uno por oportunidad o período sí | Completar el socio antes de registrar avisos | `e4-001-cr04.sql` |
| CL-042 | ¿Una alternativa a la vez? | Sí: una en curso por solicitud original; si se retira, se puede pedir otra | — | T-ALT-05 |
| CL-043 | Aviso con fecha de vigencia futura | La restricción rige desde `effectiveAt`; los casos se crean al registrar | Crear los casos al llegar la fecha | `activeRestriction` |
