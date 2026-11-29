# Diagramas — versión entregada en la Evaluación 4

Diagramas en Mermaid (GitHub los dibuja directamente). Nombres de componentes, tablas y endpoints iguales a los del código.

## 1. Contexto y contenedores

```mermaid
flowchart LR
    STU([Estudiante]) --> API
    ADV([Asesor]) --> API
    ACAD([Coordinador académico]) --> API
    COORD([Coordinador de movilidad<br/>permiso disruption.manage]) --> API
    FE["frontend/<br/>prototipo estático<br/>NO conectado"]:::proto
    STU -.-> FE
    subgraph IMAMS["IMAMS — incremento ejecutable"]
        API["API HTTP<br/>Express · src/main.ts"]
        WRK["Worker<br/>src/worker.ts"]
        DB[("PostgreSQL 16<br/>rol imams_app")]
        API --> DB
        WRK --> DB
    end
    SIS["SIS<br/>simulado"]:::sim
    NOTIF["Pasarela de notificaciones<br/>simulada"]:::sim
    SRC["Fuente del aviso oficial<br/>simulada"]:::sim
    PARTNER["Universidad socia<br/>simulada"]:::sim
    API --> SIS
    WRK --> SIS
    WRK --> NOTIF
    SRC -. "el coordinador registra el aviso" .-> COORD
    PARTNER -. "confirmación registrada por el coordinador" .-> COORD
    classDef sim fill:#f9eeda,stroke:#b58a2b
    classDef proto fill:#f0efec,stroke:#999,stroke-dasharray: 4 3
```

El estado del simulador (SIS caído o malformado, pasarela caída) vive en la tabla `sim_state`, así que la API y el worker ven lo mismo.

## 2. Componentes: antes y después

```mermaid
flowchart TB
    subgraph HTTP["http/app.ts"]
        R1["rutas existentes"]
        R2["rutas nuevas: /disruptions, /alternatives,<br/>/documents, /withdrawals, /declinations"]:::new
    end
    subgraph APP["application/"]
        APPS["applications.ts<br/>+ restricción, espera, alternativas en /status"]:::mod
        REV["review.ts<br/>+ espera"]:::mod
        NOM["nominations.ts<br/>+ documentos, restricción, espera"]:::mod
        ACC["acceptance.ts<br/>nuevo orden de candados, reemplazo de la original"]:::mod
        OFF["offers.ts<br/>+ no vence en espera"]:::mod
        OUT["outbox-worker.ts<br/>una transacción por evento"]:::mod
        LOOP["worker-loop.ts"]:::new
        DIS["disruptions.ts"]:::new
        DOC["documents.ts"]:::new
        ELIG["eligibility-service.ts"]
        AUTHZ["authz.ts"]
    end
    subgraph DOM["domain/ (reglas puras)"]
        DDIS["disruptions.ts<br/>etapa y opciones"]:::new
        DDOC["documents.ts<br/>vacíos de documentos"]:::new
        STATES["states.ts<br/>+ DRAFT→WITHDRAWN, ACCEPTED→REVOKED"]:::mod
    end
    subgraph INFRA["infrastructure/"]
        UOW["db/unit-of-work.ts"]
        MIG["db/migrate.ts<br/>+ upgrade"]:::mod
        SIM["adapters/sim-state.ts"]:::new
        MOCK["adapters/mock-sis.ts, notifiers.ts<br/>+ almacén compartido"]:::mod
    end
    R2 --> DIS
    R2 --> DOC
    R1 --> APPS
    R1 --> NOM
    R1 --> ACC
    DIS --> DDIS
    DIS --> DOC
    NOM --> DIS
    NOM --> DOC
    APPS --> DIS
    REV --> DIS
    ACC --> DIS
    DOC --> DDOC
    LOOP --> OUT
    LOOP --> OFF
    LOOP --> ELIG
    classDef new fill:#e5f4e4,stroke:#3a7d36
    classDef mod fill:#e7f1fb,stroke:#2f6fad
```

Verde: nuevo. Azul: modificado. Sin color: sin cambios. `domain/` no importa HTTP, SQL ni proveedores (T-ARCH-01).

## 3. Comportamiento: estados del caso de disrupción

```mermaid
stateDiagram-v2
    [*] --> ON_HOLD: aviso registrado<br/>(solicitud activa en el alcance)
    ON_HOLD --> OPTION_RECORDED: opción ALTERNATIVE, POSTPONE o VIRTUAL
    OPTION_RECORDED --> ON_HOLD: opción WAIT
    ON_HOLD --> RESOLVED: WITHDRAW · rechazo de oferta
    OPTION_RECORDED --> RESOLVED: WITHDRAW · alternativa aceptada
    ON_HOLD --> REVIEW_REQUIRED: suspensión levantada
    OPTION_RECORDED --> REVIEW_REQUIRED: suspensión levantada
    REVIEW_REQUIRED --> RESOLVED: reanudación con revisión<br/>(intención, socio, documentos, fechas, cupo)
    RESOLVED --> [*]
    note right of ON_HOLD
        Mientras el caso no esté RESOLVED:
        no hay revisión, nominación ni aceptación,
        y la oferta no vence.
    end note
```

La disrupción tiene dos estados, `ACTIVE → LIFTED`; cada cambio queda en `disruption_status_change` con fecha, responsable y motivo. El estado de la solicitud (`workflow_state`) no cambia por la suspensión.

## 4. Secuencia: registrar el aviso y bloquear la nominación (CR-04-BR-01)

```mermaid
sequenceDiagram
    actor C as Coordinador
    participant API
    participant DB as PostgreSQL
    C->>API: POST /disruptions (aviso, alcance)
    API->>DB: BEGIN · ¿sourceEventId ya existe? → 200 duplicate
    API->>DB: SELECT oportunidades del alcance ORDER BY id FOR UPDATE
    API->>DB: INSERT disruption, disruption_status_change (ACTIVE)
    API->>DB: SELECT solicitudes ORDER BY id FOR UPDATE
    API->>DB: SELECT nominaciones (consulta aparte, después de los candados)
    loop cada solicitud activa
        API->>DB: INSERT outbox_event (aviso público) · INSERT affected_application (etapa, aviso)
    end
    API->>DB: INSERT audit_event · COMMIT
    API-->>C: 201 casos por etapa
    C->>API: POST /applications/{id}/nominations
    API->>DB: SELECT oportunidad FOR UPDATE · ¿documentos? ¿restricción activa?
    API-->>C: 409 OPPORTUNITY_SUSPENDED (sin nominación ni auditoría de éxito)
```

Si la nominación llega mientras se registra el aviso, una de las dos espera el candado de la oportunidad: o la nominación entra primero (y el caso queda como `NOMINATED`) o se rechaza (T-DIS-12).

## 5. Secuencia: alternativa sin cupo (CR-04-BR-04/05)

```mermaid
sequenceDiagram
    actor S as Estudiante
    actor C as Coordinador
    participant API
    S->>API: POST /applications/{original}/alternatives (otra oportunidad)
    API-->>S: 201 borrador vinculado · revisión prioritaria · original sigue en espera
    S->>API: POST /applications/{alt}/submissions
    API-->>S: elegibilidad consultada de nuevo al SIS
    Note over API: triaje, aprobación académica y documentos de la nueva oportunidad
    C->>API: POST /applications/{alt}/nominations
    API-->>C: 409 QUOTA_EXCEEDED (no hay cupo, nada se confirma)
    Note over API: la solicitud original se conserva y su caso sigue abierto
```

## 6. Secuencia: levantar y reanudar (CR-04-BR-08/09)

```mermaid
sequenceDiagram
    actor C as Coordinador
    actor S as Estudiante
    participant API
    C->>API: POST /disruptions/{id}/status-changes LIFTED + motivo
    API-->>C: 200 · historial ACTIVE→LIFTED (fecha, responsable) · casos abiertos → REVIEW_REQUIRED
    S->>API: POST /nominations/{n}/acceptances
    API-->>S: 409 APPLICATION_ON_HOLD (nada se reanuda solo)
    C->>API: POST .../resumptions (intención y socio confirmados)
    API->>API: ¿documentos vencidos? ¿período? ¿cupo? → si falla, 409 RESUME_BLOCKED
    API-->>C: 200 caso RESOLVED · plazo de la oferta renovado
    S->>API: POST /nominations/{n}/acceptances
    API-->>S: 200 ACCEPTED
```

## 7. Datos: tablas nuevas y modificadas

```mermaid
erDiagram
    OPPORTUNITY ||--o{ APPLICATION : "recibe"
    OPPORTUNITY ||--o{ REQUIREMENT_VERSION : "versiones"
    DISRUPTION ||--o{ DISRUPTION_STATUS_CHANGE : "historial BR-09"
    DISRUPTION ||--o{ AFFECTED_APPLICATION : "casos"
    APPLICATION ||--o{ AFFECTED_APPLICATION : "afectada por"
    APPLICATION ||--o{ APPLICATION : "alternativa de"
    APPLICATION ||--o{ DOCUMENT_VERSION : "documentos"
    OUTBOX_EVENT ||--o| AFFECTED_APPLICATION : "aviso del estudiante"
    OPPORTUNITY {
        text opportunity_id PK
        text partner_id "nuevo"
        text term
    }
    REQUIREMENT_VERSION {
        int version_no
        text_array required_document_types "nuevo"
    }
    APPLICATION {
        text application_id PK
        text workflow_state
        text alternative_of_application_id "nuevo"
        text origin_disruption_id "nuevo"
        boolean priority_review "nuevo"
    }
    DISRUPTION {
        text disruption_id PK
        text source_event_id UK
        text disruption_type
        text scope_partner_id
        text scope_opportunity_id
        text scope_academic_period
        text internal_notes "restringido"
        text student_message
        boolean new_applications_allowed
        boolean new_nominations_allowed
        text status "ACTIVE LIFTED"
    }
    DISRUPTION_STATUS_CHANGE {
        text from_status
        text to_status
        timestamptz effective_at
        text changed_by
        text reason
    }
    AFFECTED_APPLICATION {
        text stage_at_impact
        text handling_status
        text student_option
        bigint notice_event_id
        timestamptz acknowledged_at
        jsonb review_checks
    }
    DOCUMENT_VERSION {
        text document_type
        int version_no
        text sha256
        date expires_on
        text status
    }
    OUTBOX_EVENT {
        bigint event_id PK
        text state
        timestamptz delivered_at "nuevo"
        text last_error "nuevo"
    }
```

Tabla solo de simulación: `sim_state(key, value)`. Esquema completo: `db/schema.sql`; migraciones desde la E3: `db/migrations/`.
