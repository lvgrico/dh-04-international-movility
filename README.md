# IMAMS — International Mobility Application Management System

**Horizon University · Digital Horizon Initiative · Diseño de Software II** · Proyecto **DH-04** · Evaluación 4

IMAMS gestiona la movilidad internacional saliente: oportunidades con universidades socias, solicitudes de estudiantes, elegibilidad validada contra el SIS, revisión documental y académica, nominación con cupo, decisión del socio y aceptación del estudiante, con auditoría completa. En esta entrega responde a la solicitud de cambio **CR-04 — Suspensión de destinos y replanificación de movilidad**.

Este README sigue los cinco pasos de la entrega: **identificar → preparar → adaptar datos → ejecutar → verificar**.

---

## 1. Identificar

| | |
|---|---|
| Versión entregada | rama `evaluation-4`, tag **`evaluation-4`** |
| Versión base | tag `evaluation-3` (primer incremento) |
| Cambio | CR-04, reglas CR-04-BR-01 a BR-09 · [solicitud y alcance](docs/cambio-e-impacto/01-solicitud-y-alcance.md) |
| Video | enlace en [`evidence/video-e4.md`](evidence/video-e4.md) (misma versión que este ZIP) |

| Integrante | Rol |
|---|---|
| Laura González Rico | Product Owner / analista de requisitos · líder de frontend |
| Jesús Marquez | Líder técnico / arquitecto |
| Daniel Oliveros | Seguridad y calidad (autorización, privacidad, plan de pruebas) |
| Paulina Valencia | Desarrolladora backend · responsable de la prueba de concepto |

**Qué es real y qué es simulado.**
- **Implementado y probado contra PostgreSQL real:**
  - todo el flujo de la E3;
  - CR-04 completo: registro del aviso, restricción, espera, opciones por etapa, alternativas, avisos con acuse, levantamiento con revisión, historial y reporte;
  - control de documentos antes de nominar.
- **Simulado:**
  - el SIS;
  - la pasarela de notificaciones;
  - el login institucional;
  - la fuente del aviso oficial;
  - la confirmación del socio;
  - el almacenamiento de archivos (solo se guarda el hash).
- **No construido:** el frontend de `frontend/` es un **prototipo estático con datos fijos, no conectado a la API**, y no incluye CR-04. Todo lo de CR-04 se demuestra por la API y las pruebas.

## 2. Preparar

Requisitos: **Node.js ≥ 20** (probado con 22), **PostgreSQL 16** (o Docker) y una terminal **bash** (en Windows: Git Bash, no PowerShell).

```bash
npm ci                              # dependencias exactas del package-lock.json
docker compose up -d db             # o un PostgreSQL 16 propio con superusuario postgres / contraseña imams
cp .env.example .env                # valores de ejemplo, sin secretos reales
export $(grep -v '^#' .env | xargs)
```

Las pruebas usan una base aparte, `imams_test`. Créala una sola vez:

```bash
node -e "const {Client}=require('pg');const c=new Client(process.env.DATABASE_ADMIN_URL);c.connect().then(()=>c.query('CREATE DATABASE imams_test')).then(()=>console.log('imams_test creada')).catch(e=>console.log(e.message)).finally(()=>c.end())"
```

Si dice `already exists`, ya estaba creada.

## 3. Adaptar datos

Hay dos caminos, según la base que se tenga:

| Situación | Comando | Qué hace |
|---|---|---|
| Instalación nueva o demostración | `npm run db:reset` | Crea el esquema, el rol `imams_app` y los datos sintéticos. **Borra todo lo que hubiera** |
| Ya existe una base de la Evaluación 3 con datos | `npm run db:upgrade` | Aplica `db/migrations/e4-001…e4-003` sin perder datos; se puede ejecutar más de una vez |

Qué adapta la migración de una base E3:
- asigna a cada oportunidad su socio (`partner_id`);
- deja las versiones de requisitos sin documentos obligatorios, como se publicaron;
- crea las tablas de CR-04 y de documentos vacías;
- agrega las columnas de entrega del outbox.

La prueba T-MIG-01 parte de una base E3 real (`db/history/`), migra dos veces y compara con una instalación limpia. Detalle: [E4-ADR-008](docs/arquitectura-y-adrs/adrs-evaluacion-4.md).

## 4. Ejecutar

```bash
npm start              # API en http://localhost:3000 (ENABLE_SIMULATORS=true habilita /sim/*)
npm run worker         # opcional, en otra terminal: worker independiente (comparte el estado del simulador)
```

En otra terminal, con la API corriendo:

```bash
npm run db:reset && npm run demo:cr04    # recorrido guiado de CR-04 (el que se muestra en el video)
npm run db:reset && npm run demo         # recorrido de la Evaluación 3 (cupo, inelegible, caída del SIS, auditoría)
```

`demo:cr04` muestra, en orden:
1. tres estudiantes de TU Munich en etapas distintas (lista para nominar, admitido con oferta abierta, borrador) y Chile sin cupo;
2. el registro del aviso, y el mismo aviso registrado otra vez sin efecto;
3. la nominación y el envío bloqueados (BR-01);
4. nada se rechaza, cada etapa con sus opciones y el estudiante sin acceso a las notas internas; la aceptación de la oferta queda en espera (BR-02, BR-03, BR-07);
5. un aviso por estudiante, con entrega y acuse (BR-06);
6. una alternativa en Chile rechazada por falta de cupo, y otra en Aalto que se acepta y reemplaza a la original (BR-04, BR-05);
7. el levantamiento sin reanudación automática, la reanudación rechazada sin la confirmación del socio y luego aceptada (BR-08, BR-09);
8. el reporte de seguimiento.

**Usuarios sintéticos** (`POST /api/v1/auth/login {"subject":"..."}` → token Bearer):

| Usuario | Rol |
|---|---|
| `stu-0001`, `stu-0002` | Estudiantes de ENG, elegibles |
| `stu-0003` | Estudiante de BUS |
| `stu-0004` | Estudiante de ENG con promedio bajo |
| `adv-01` | Asesor |
| `coord-01` | Coordinador con permiso `disruption.manage` |
| `coord-senior` | Coordinador con `disruption.manage` y `nomination.override` |
| `acad-eng`, `acad-bus` | Coordinadores académicos |
| `it-01` | Servicios de TI |

**Oportunidades sintéticas:**

| Oportunidad | Destino | Período | Cupos | Condición |
|---|---|---|---|---|
| `OPP-2027-01` | U. de Chile, socio `PARTNER-LATAM-003` | 2027-S1 | 1 | — |
| `OPP-2027-02` | TU Munich, socio `PARTNER-EU-018` | 2027-S1 | 2 | Promedio ≥ 3.3 |
| `OPP-2027-03` | Aalto, socio `PARTNER-EU-022` | 2027-S2 | 1 | — |
| `OPP-2027-04` | Melbourne, socio `PARTNER-APAC-004` | 2027-S2 | 1 | Exige `PASSPORT` y `TRANSCRIPT` |

**Endpoints de CR-04** (bajo `/api/v1`):

| Endpoint | Para qué |
|---|---|
| `POST /disruptions` | Registrar el aviso (idempotente por `sourceEventId`) |
| `GET /disruptions` | Listar avisos |
| `GET /disruptions/{id}` | Detalle, con las notas internas (solo coordinador) |
| `GET /disruptions/{id}/summary` | Seguimiento operativo |
| `POST /disruptions/{id}/status-changes` | Levantar: `{"status":"LIFTED","reason":"..."}` |
| `POST /disruptions/{id}/affected-applications/{appId}/options` | El estudiante elige `WAIT`, `ALTERNATIVE`, `POSTPONE`, `VIRTUAL` o `WITHDRAW`, según su etapa |
| `POST /disruptions/{id}/affected-applications/{appId}/acknowledgements` | El estudiante confirma que leyó el aviso |
| `POST /disruptions/{id}/affected-applications/{appId}/resumptions` | El coordinador reanuda: `studentIntentConfirmed`, `partnerConfirmed` |
| `POST /applications/{id}/alternatives` | Alternativa vinculada |
| `POST /applications/{id}/withdrawals` | Retiro |
| `POST /nominations/{id}/declinations` | Rechazo de la oferta |
| `GET`/`POST /applications/{id}/documents`, `POST .../documents/{docId}/decisions` | Documentos |

Ejemplo de aviso:

```json
POST /api/v1/disruptions
{ "sourceEventId": "MOB-DISRUPTION-2026-014", "scope": { "partnerId": "PARTNER-EU-018", "academicPeriod": "2027-S1" },
  "disruptionType": "NOMINATIONS_SUSPENDED", "effectiveAt": "2026-11-10T14:00:00Z", "expectedReviewDate": "2026-12-01",
  "reasonCategory": "TRAVEL_AND_OPERATIONAL_RISK", "newApplicationsAllowed": false, "newNominationsAllowed": false,
  "internalNotes": "texto restringido", "studentMessage": "Tu destino está suspendido temporalmente; tu solicitud se conserva." }
```

Simuladores (fuera de `/api/v1`, solo con `ENABLE_SIMULATORS=true`):
- `POST /sim/sis {"mode":"down"|"malformed"|"ok"}`;
- `POST /sim/notifier {"failing":true|false}`;
- `GET /sim/state`;
- `POST /sim/worker/run` (ejecuta un ciclo del worker).

Los endpoints de la Evaluación 3 siguen igual: ver [`docs/historial/evaluacion-3/README.md`](docs/historial/evaluacion-3/README.md).

## 5. Verificar

```bash
npm run typecheck      # sin errores
npm test               # 76 pruebas, pass 76, fail 0
```

Las pruebas corren contra PostgreSQL real (`imams_test`, conectando como `imams_app`) y por HTTP real. Para generar la evidencia de la entrega, sobre el último commit, con el árbol limpio:

```bash
RESPONSABLE="Laura González" npm run evidence:tests   # 76 pruebas con 100/50/20/20/3 intentos de concurrencia → evidence/test-run.md
RESPONSABLE="Laura González" npm run measure:sis      # QS-03: 20 caídas del SIS, worker real → evidence/sis-recovery.md
```

`measure:sis` **borra y vuelve a sembrar** la base de `DATABASE_ADMIN_URL`, igual que `db:reset`. Cada archivo de evidencia registra:
- el commit y el tag;
- el entorno;
- la fecha;
- la duración;
- la persona responsable.

Resultado esperado:
- `evidence/test-run.md`: **PASS 76/76**.
- `evidence/sis-recovery.md`: todos los intentos validados en menos de 60 s.

Después se hace commit de `evidence/` (con el enlace del video ya puesto en `video-e4.md`) y el tag `evaluation-4` se crea sobre ese commit. Así, los archivos de evidencia nombran el commit anterior, que tiene exactamente el mismo código y documentación; el commit del tag solo agrega `evidence/`.

**Limitaciones conocidas** (detalle en [`05-limitaciones-y-riesgos.md`](docs/cambio-e-impacto/05-limitaciones-y-riesgos.md)):
- el frontend es un prototipo estático;
- el login es simulado, sin contraseña;
- el socio y el almacenamiento de archivos son simulados;
- las pruebas de concurrencia son una muestra de intentos, no una prueba formal;
- no hay pruebas de carga.

---

## Documentación de la Evaluación 4

| Carpeta | Documento | Contenido |
|---|---|---|
| `docs/cambio-e-impacto/` | [01 Solicitud y alcance](docs/cambio-e-impacto/01-solicitud-y-alcance.md) | Necesidad, alcance por regla, fuera de alcance |
| | [02 Análisis de impacto](docs/cambio-e-impacto/02-analisis-de-impacto.md) | Qué es nuevo, modificado o reutilizado, por zona |
| | [03 Clarificaciones y supuestos](docs/cambio-e-impacto/03-clarificaciones-y-supuestos.md) | CL-027 a CL-043, pendientes de confirmar con la oficina |
| | [04 Respuesta a la retroalimentación](docs/cambio-e-impacto/04-respuesta-retroalimentacion-e3.md) | Cada observación de la E3 y cómo se atendió |
| | [05 Limitaciones y riesgos](docs/cambio-e-impacto/05-limitaciones-y-riesgos.md) | Estado de L-1…L-9, limitaciones y riesgos nuevos |
| `docs/arquitectura-y-adrs/` | [Arquitectura vigente](docs/arquitectura-y-adrs/arquitectura-vigente.md) | Contexto, contenedores, módulos, interfaces, datos, candados, autorización, fallos |
| | [ADRs de la Evaluación 4](docs/arquitectura-y-adrs/adrs-evaluacion-4.md) | E4-ADR-001…008 y revisión de las decisiones anteriores |
| `docs/diagramas-y-trazabilidad/` | [Diagramas](docs/diagramas-y-trazabilidad/diagramas.md) | Contexto, componentes, estados, secuencias, datos (Mermaid) |
| | [Trazabilidad CR-04](docs/diagramas-y-trazabilidad/trazabilidad-cr04.md) | Regla → decisión → código → interfaz → prueba |
| `evidence/` | `test-run.md`, `sis-recovery.md`, `video-e4.md` | Evidencia generada sobre la versión entregada |

## Estructura del repositorio

```text
.
├── README.md
├── package.json  package-lock.json  tsconfig.json  docker-compose.yml  .env.example
├── src/          domain/  application/  infrastructure/  http/  main.ts  worker.ts
├── tests/        node:test contra PostgreSQL y HTTP reales (12 archivos, 76 pruebas)
├── scripts/      demo.ts  demo-cr04.ts  measure-sis-recovery.ts  evidence-tests.ts
├── db/           schema.sql  seed.sql  migrations/ (E3 → E4)  history/ (esquema y datos de la E3)
├── frontend/     prototipo estático navegable, datos fijos, NO conectado a la API
├── evidence/     evidencia de la Evaluación 4
└── docs/
    ├── cambio-e-impacto/
    ├── arquitectura-y-adrs/
    ├── diagramas-y-trazabilidad/
    └── historial/              # evaluaciones 1, 2 y 3, tal como se entregaron
```

## Estado por evaluación

| Evaluación | Contenido | Dónde | Estado |
|---|---|---|---|
| 1 — Visión y requisitos | Visión, requisitos, backlog, riesgos, interesados | [`docs/historial/evaluation-1/`](docs/historial/evaluation-1/) | Documentada (revisión 1.1) |
| 2 — Arquitectura y diseño | Escenarios de calidad, 11 ADRs, vistas, datos, interfaces, seguridad, plan de pruebas | [`docs/historial/evaluation-2/`](docs/historial/evaluation-2/) | Documentada |
| 3 — Primer incremento | Solicitud → elegibilidad → triaje → decisión académica → nominación con cupo → decisión del socio → aceptación; 37 pruebas | [`docs/historial/evaluacion-3/`](docs/historial/evaluacion-3/) · tag `evaluation-3` | Implementada y verificada |
| 4 — Cambio CR-04 | Suspensión de destinos y replanificación; documentos; correcciones de la E3; 76 pruebas | esta rama · tag `evaluation-4` | Implementada y verificada |

## Convenciones

- **Identificadores:**
  - `CR-04-BR-` reglas del cambio;
  - `E2-ADR-` / `E3-ADR-` / `E4-ADR-` decisiones;
  - `QS-` escenarios de calidad;
  - `CL-` clarificaciones;
  - `L-` limitaciones;
  - `R-` riesgos;
  - `T-` pruebas.
- **Diagramas** en bloques Mermaid; GitHub los dibuja directamente.
- **Datos sintéticos.** No se suben datos reales de estudiantes, documentos ni secretos.
- **Regla de honestidad:** cada capacidad se marca como implementada, simulada, diseñada o pendiente; un diagrama o un plan de pruebas no demuestra que algo funcione.
