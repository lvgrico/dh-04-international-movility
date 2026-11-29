# Decisiones de arquitectura — Evaluación 4

Cada ADR explica el contexto nuevo, las alternativas comparadas, la decisión, sus consecuencias y cómo se comprueba. Los ADR anteriores **no se borran**: la §2 dice cuáles se mantienen, se refinan o se reemplazan.

## 1. ADRs nuevos

### E4-ADR-001 — La disrupción es un registro aparte del estado de la solicitud

**Contexto.** CR-04 exige que una suspensión no rechace ni borre solicitudes (BR-02), que cada etapa se trate distinto (BR-03) y que levantarla no reanude nada solo (BR-08). El diseño ya tenía un mecanismo parecido, la devolución para nueva postulación de E2-ADR-010, que devuelve **todas** las solicitudes activas.

**Alternativas.**
- **A. Agregar estados a la solicitud** (`SUSPENDED`, `ON_HOLD`…). Pocas piezas, pero mezcla dos conceptos: se pierde la etapa en que estaba la solicitud y cada regla existente tendría que conocer los estados nuevos.
- **B. Reutilizar la devolución de E2-ADR-010.** Contradice BR-02 y BR-08: devolver también las aceptadas y obliga a postular de nuevo.
- **C. Registro aparte:** `disruption` (hecho sobre oportunidades) + `affected_application` (un caso por solicitud, con etapa, opción, aviso y revisión), coordinado por un módulo nuevo `disruptions.ts` que reutiliza las reglas de nominación y revisión.

**Decisión.** C. Es la misma idea de E2-ADR-004 ("decisiones distintas, registros distintos").

**Consecuencias.** La solicitud conserva su estado y su historia; el caso tiene su propia máquina de estados (`ON_HOLD → OPTION_RECORDED → REVIEW_REQUIRED → RESOLVED`); los comandos existentes solo agregan una comprobación (`assertNotOnHold`). Costo: una consulta más en cada comando que avanza una solicitud.

**Comprobación.** T-DIS-01..11; la prueba de BR-02 verifica que ninguna solicitud cambió de estado.

### E4-ADR-002 — La restricción se comprueba dentro de los candados que ya existían, con un orden único

**Contexto.** Guía §5.6: "¿Qué ocurre si llega una nominación mientras se registra una suspensión?". La nominación ya bloqueaba la oportunidad (E2-ADR-003) y la aceptación tenía su propio orden (E3-ADR-003).

**Decisión.** Registrar un aviso bloquea las oportunidades del alcance (por id) y luego sus solicitudes (por id). La nominación y el envío comprueban la restricción **con la oportunidad ya bloqueada**, así que una suspensión que se registra al mismo tiempo o se ve o espera a que la nominación termine. La aceptación pasa a: candado consultivo por estudiante y período → solicitudes del estudiante por id → nominación. Orden completo:

| Comando | Orden |
|---|---|
| Registrar aviso | oportunidades (por id) → solicitudes (por id) |
| Nominar | oportunidad → solicitud |
| Enviar | oportunidad (compartido) → solicitud |
| Aceptar | candado consultivo (estudiante, período) → solicitudes del período + original (por id) → aceptación → nominación |
| Retirar, rechazar oferta, opción, alternativa | solicitud → caso / nominación → aceptación |

Nadie toma una oportunidad después de una solicitud, y las solicitudes siempre se toman por id: no hay ciclos.

**Hallazgo al construir.** La carrera T-DIS-13 mostró un defecto: si una aceptación y una suspensión ocurrían a la vez, el caso anotaba la etapa `ADMITTED` aunque la aceptación ya estuviera confirmada. La consulta que esperaba el candado leía la tabla de nominaciones como estaba **antes** de esperar. Se corrigió leyendo la nominación en una consulta aparte, después de obtener los candados.

**Comprobación.** T-DIS-12 (nominación contra suspensión) y T-DIS-13 (aceptación contra suspensión), N intentos cada una, con ambos resultados posibles observados; T-ACC-01 (50 intentos) y T-QUO-01 (100 intentos) siguen pasando.

### E4-ADR-003 — La alternativa es una solicitud nueva vinculada, que pasa por el flujo normal

**Contexto.** BR-04 (no sobrescribir la original) y BR-05 (revalidar elegibilidad, cupo, fechas y aprobación). Además, E2-ADR-011 (una aceptación por período) chocaba con aceptar una alternativa si la original ya estaba aceptada.

**Alternativas.** (A) Cambiar la oportunidad de la solicitud original: sobrescribe la historia. (B) Trasladar la nominación y el cupo a la nueva oportunidad: se saltaría cupo, SIS y aprobación académica. (C) Solicitud nueva, vinculada a la original y a la disrupción, en borrador y con revisión prioritaria.

**Decisión.** C. La alternativa se envía, se valida otra vez con el SIS y pasa por triaje, aprobación académica, documentos de la nueva oportunidad y cupo. La original sigue en espera; cuando se acepta la oferta de la alternativa, la original se retira con motivo `REPLACED_BY_ALTERNATIVE` y se liberan su cupo y su aceptación **en la misma transacción** (refina E2-ADR-011).

**Comprobación.** T-ALT-01..06; T-ALT-03 es la comprobación que pide la rúbrica ("una alternativa sin cupo no se confirma").

### E4-ADR-004 — Un aviso por estudiante en el outbox y una transacción por evento

**Contexto.** BR-06 pide avisos masivos con entrega y acuse trazables por estudiante. La limitación L-6 de la E3: 50 eventos en una transacción; un error inesperado deshacía las marcas de los ya enviados y se reenviaban.

**Alternativas.** Una tabla de entregas aparte (duplica lo que el outbox ya sabe) o mantener el lote (no resuelve L-6).

**Decisión.** Cada caso guarda el id de **su** evento del outbox; el evento guarda `delivered_at` y `last_error`; el acuse es una acción del estudiante sobre su caso. El worker procesa cada evento en su propia transacción.

**Consecuencias.** Entregado, no entregado y confirmado son tres hechos distintos y visibles para el coordinador. Refina E2-ADR-007 y E3-ADR-006.

**Comprobación.** T-ACK-01, T-NOT-02 (falla con el worker de la E3).

### E4-ADR-005 — Levantar la suspensión no reanuda: cada caso pasa a revisión

**Contexto.** BR-08: al levantar se revisan intención del estudiante, fechas, documentos, confirmación del socio y cupo.

**Alternativas.** Reanudar todo al levantar (contradice BR-08) o pedir a cada estudiante que postule de nuevo (pierde la historia).

**Decisión.** Levantar cambia la disrupción a `LIFTED` (con historial) y pasa cada caso abierto a `REVIEW_REQUIRED`. El coordinador reanuda caso por caso, registrando la intención del estudiante y la confirmación del socio; el sistema revisa documentos vencidos, período de solicitud y cupo (`409 RESUME_BLOCKED` si algo falla) y devuelve a una oferta congelada su plazo completo.

**Comprobación.** T-LIFT-01..04.

### E4-ADR-006 — Módulo mínimo de documentos dentro de la nominación

**Contexto.** Retroalimentación de la E3 (L-3, F-5). E2-ADR-008 decía que los archivos viven fuera de la base.

**Decisión.** Tabla `document_version` con solo metadatos (tipo, versión, hash SHA-256, tamaño, vencimiento, revisión); el contenido se descarta (almacén simulado). Los tipos requeridos forman parte de la versión de requisitos. La nominación comprueba que la última versión de cada tipo esté aceptada y vigente.

**Comprobación.** T-DOC-00..05.

### E4-ADR-007 — Estado del simulador compartido en la base de datos

**Contexto.** L-8: la API y el worker independiente tenían cada uno su propio simulador.

**Decisión.** Tabla `sim_state` (solo simulación) leída por ambos procesos; sin almacén, el simulador sigue en memoria (pruebas). El ciclo del worker se extrae a `worker-loop.ts`.

**Comprobación.** T-SIM-01..02, T-INT-04, `npm run measure:sis` con procesos separados.

### E4-ADR-008 — Migraciones incrementales e idempotentes

**Contexto.** La rúbrica pide adaptar los datos previos; solo existía `db:reset`, que borra todo.

**Decisión.** `db/migrations/e4-00N-*.sql` (`npm run db:upgrade`), idempotentes, aplicadas en orden sobre una base de la E3. `schema.sql` sigue siendo la instalación nueva completa; una prueba exige que ambos caminos den la misma estructura.

**Comprobación.** T-MIG-01 (falla si a la migración le falta una columna).

## 2. Revisión de los ADR anteriores

| ADR | Estado en la E4 | Motivo |
|---|---|---|
| E2-ADR-001 Versiones de requisitos | **Refinado** | Los documentos requeridos son parte de la versión y de su huella material |
| E2-ADR-002 Monolito modular + worker | **Mantenido** | No se agregan servicios; el ciclo del worker se extrae (E4-ADR-007) |
| E2-ADR-003 Cupo por transacción con candado | **Refinado** | La restricción de CR-04 se comprueba dentro del mismo candado (E4-ADR-002) |
| E2-ADR-004 Tres decisiones, tres modelos | **Mantenido y ampliado** | El caso de disrupción es otro registro separado (E4-ADR-001) |
| E2-ADR-005 El SIS es la fuente | **Mantenido** | Las alternativas vuelven a consultar el SIS |
| E2-ADR-006 Auditoría en la transacción | **Mantenido** | Todas las acciones nuevas se auditan en su transacción |
| E2-ADR-007 Outbox transaccional | **Refinado** | Una transacción por evento; entrega por destinatario (E4-ADR-004) |
| E2-ADR-008 Documentos fuera de la base | **Implementado en parte** | Metadatos en la base, contenido simulado (E4-ADR-006) |
| E2-ADR-009 Identidad ≠ autorización | **Mantenido** | Permiso nuevo `disruption.manage` |
| E2-ADR-010 Cambio material del socio | **Mantenido, no reutilizado, sin implementar** | Su devolución masiva contradice CR-04; la interacción queda abierta (CL-037) |
| E2-ADR-011 Una aceptación por período | **Refinado** | Aceptar una alternativa reemplaza a la original en la misma transacción (E4-ADR-003) |
| E3-ADR-001 Express + pg | **Mantenido** | — |
| E3-ADR-002 Guardar el envío antes de consultar el SIS | **Mantenido** | — |
| E3-ADR-003 Orden de candados de la aceptación (insert primero) | **Reemplazado por E4-ADR-002** | El candado consultivo por estudiante y período cumple el papel del insert temprano y permite liberar la original antes del índice único |
| E3-ADR-004 Dos roles de base de datos | **Mantenido** | Las migraciones dan permisos al rol `imams_app` sobre las tablas nuevas |
| E3-ADR-005 Identidad simulada | **Mantenido** | — |
| E3-ADR-006 Lease del outbox por candado de fila | **Refinado por E4-ADR-004** | El candado ahora es de un evento a la vez |
