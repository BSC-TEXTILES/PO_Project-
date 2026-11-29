# 02. Project Architecture & Technical Blueprint

> **Document ID**: DOC-SAAS-02  
> **System Architecture**: Modular Service-Oriented Monolith with Edge Acceleration  
> **Production Environment**: Hostinger Cloud Linux / LiteSpeed Enterprise / MariaDB 11.8  
> **Audience**: Principal Architects, Software Engineers, DevOps/SRE

---

## 1. Architectural Topology & System Boundaries

The application utilizes an optimized **Tiered Monolithic Architecture** with decoupled asynchronous workers, optimized for high performance, low maintenance overhead, and multi-tenant security isolation.

```mermaid
flowchart TB
    subgraph ClientTier ["Client Presentation Layer (Vite 6 + React 18)"]
        Browser["Desktop & Mobile Browsers (po.bsctextiles.in)"]
        WSClient["WebSocket Client (Push Notifications & Chat)"]
        StateEngine["React Auth & Cart State Contexts"]
    end

    subgraph EdgeTier ["Edge & Web Gateway Layer"]
        LiteSpeed["LiteSpeed Web Server (lsnode.js)"]
        TLSTerm["TLS 1.3 Termination"]
        StaticEngine["Static Asset Pipeline (/dist, /uploads)"]
    end

    subgraph AppTier ["Application & Business Logic Layer (Node.js 20 LTS)"]
        KeepAliveDaemon["Self-Healing Keep-Alive Loop (240s HTTP)"]
        SecurityChain["Security, CORS & Rate Limiting Middleware"]
        AuthRBAC["JWT & Multi-Tenant RBAC Guard"]
        DomainServices["Domain Service Layer (PO, LR, DMS, Inventory)"]
        AsyncQueue["In-Memory Task Queue & Background Workers"]
        WSHub["WebSocket Event Hub"]
    end

    subgraph PersistenceTier ["Persistence & Relational Database Layer"]
        Pool["MySQL2 Connection Pool (Max 10 Conns, Auto-Reconnect)"]
        MariaDB[("MariaDB 11.8.9-log Enterprise Database")]
        FileVault["Encrypted Local Disk Storage (/uploads)"]
    end

    subgraph ExternalGateways ["External Partner & Carrier Gateways"]
        VRLGateway["VRL Logistics Tracking Gateway"]
        TCIGateway["TCI Express Logistics Gateway"]
        WhatsAppBridge["WhatsApp Business Service Provider (BSP)"]
    end

    Browser -->|HTTPS| TLSTerm --> LiteSpeed
    WSClient -->|WSS| TLSTerm --> LiteSpeed
    LiteSpeed --> StaticEngine
    LiteSpeed --> SecurityChain
    SecurityChain --> AuthRBAC --> DomainServices
    DomainServices --> Pool --> MariaDB
    DomainServices --> FileVault
    DomainServices --> WSHub
    DomainServices --> AsyncQueue
    AsyncQueue --> VRLGateway & TCIGateway & WhatsAppBridge
    KeepAliveDaemon -.->|Periodic Ping| SecurityChain
```

---

## 2. Directory Structure & Modular Breakdown

The repository is structured into distinct, decoupled subsystems:

```
-BSC-ExclusivePOMS/
├── backend/
│   ├── database/mysql/             # MariaDB 11.8 production SQL migration files (001 to 008)
│   ├── src/
│   │   ├── app.js                  # Express pipeline, CORS, body parsers, static directories
│   │   ├── server.js               # HTTP/WS server listener, 240s keep-alive loop, shutdown traps
│   │   ├── config.js               # Environment variables parser & fail-fast validation
│   │   ├── db.js                   # MySQL2 pool wrapper, parameter normalizer ($1->?), reconnect
│   │   ├── autoMigrate.js          # Startup auto-migrator & super-admin seeder
│   │   ├── middleware/             # Auth, RBAC, Rate-limit, and audit interceptors
│   │   ├── routes/                 # 23 domain Express routes
│   │   ├── services/               # Logistics adapters, OCR engine, QR generators, PDF export
│   │   └── utils/                  # Cryptography, HTTP errors, and logging utilities
│   └── tests/                      # Unit, DB integration, and OCR tracking test suites
├── frontend/
│   ├── src/
│   │   ├── App.jsx                 # Client-side routing, theme management, error boundary
│   │   ├── main.jsx                # DOM bootstrap, security headers, global providers
│   │   ├── api.js                  # Axios client with automatic bearer token attachment
│   │   ├── auth.jsx                # Global authentication & shopping cart React contexts
│   │   ├── styles.css              # Universal design tokens and high-contrast styling
│   │   ├── workspace.css           # Enterprise layout, sidebar, and form polish
│   │   ├── components/             # Reusable UI widgets (Sidebar, Topbar, Modal, DataTable)
│   │   └── pages/                  # Page-level route views (Dashboard, POList, LRTracking, etc.)
│   └── vite.config.js              # Vite bundler configuration & local dev proxy
```

---

## 3. Request-Response Lifecycle Flow

```mermaid
sequenceDiagram
    autonumber
    actor Client as User / Browser
    participant Gate as LiteSpeed Gateway
    participant Mid as Express Middleware Chain
    participant Route as Domain Route Controller
    participant Svc as Business Service
    participant DB as MariaDB 11.8 Pool
    participant Audit as Audit Logger

    Client->>Gate: HTTPS Request (Authorization: Bearer <token>)
    Gate->>Mid: Forward to Node.js localhost:4040
    Mid->>Mid: Rate Limit Check (60 req/min for auth, 300 req/min for API)
    Mid->>Mid: Verify JWT Signature & Expiry
    Mid->>DB: Check Session Validity (user_sessions)
    Mid->>Mid: Evaluate RBAC Permissions (user_permissions)
    alt Unauthorized
        Mid-->>Client: 401 Unauthorized / 403 Forbidden
    else Authorized
        Mid->>Route: Route Handler
        Route->>Svc: Execute Business Logic
        Svc->>DB: Execute Parameterized SQL within Transaction
        DB-->>Svc: Query Results / Insert ID
        Svc->>Audit: Async Record State Mutation (audit_logs)
        Route-->>Gate: 200 OK / 201 Created { ok: true, data: {...} }
        Gate-->>Client: HTTPS Response Payload
    end
```

---

## 4. Key Architectural Patterns Employed

1. **Adapter Pattern (Logistics Carriers)**: The logistics subsystem decouples carrier-specific tracking protocols behind `BaseTransporterAdapter`. New logistics carriers (TCI, Rivigo, BlueDart) can be integrated without touching route logic.
2. **Repository / Query Normalization Pattern (`db.js`)**: Converts parameterized queries (`$1, $2`) to MySQL/MariaDB placeholders (`?`), handles type coercion for dates, integers, and JSON objects, and retries on transient connection resets.
3. **Optimistic Locking & ACID Transactions**: Critical financial operations (PO creation, approval transitions, goods receiving) execute inside `db.transaction()` ensuring atomicity.
4. **Idempotent Bootstrapping (`autoMigrate.js`)**: Executes pending database migrations sequentially on application startup without requiring manual CLI database execution.
