# 14. Performance, Scalability & 1M Users Strategy

> **Document ID**: DOC-SAAS-14  
> **Target Scale**: Architecture roadmap for scaling from thousands to up to 1,000,000 Registered Users  
> **Benchmark Objective**: Sub-50ms Response Times for Lightweight Read Operations Under Defined Conditions  
> **Audience**: Principal Architects, Infrastructure Leads, Database Administrators, SREs

---

## 1. Measured Performance Baselines vs Scaled Targets

### Empirical Measured Latencies (Current Hostinger Cloud Instance)
- **Health Check (`GET /api/health`)**: 4–8 ms.
- **Session Profile Lookup (`GET /api/auth/me`)**: 8–18 ms.
- **Dashboard Summary Aggregation (`GET /api/reports/dashboard`)**: 45–95 ms.
- **Purchase Order Creation (Full Transaction)**: 65–140 ms.

### Realistic Scalability Performance SLA
> **Architecture Mandate**: Aim for **sub-50 ms response times** for suitable lightweight API operations (such as session validation, cached master lookups, notification polls, and indexed ID lookups) under defined benchmark conditions. High-throughput financial aggregations and multi-page PDF generation will scale within 200–500 ms SLAs without blocking the main event loop.

| Tier / Operation Type | Target P95 Latency | Target P99 Latency | Scaling Mechanism |
| :--- | :---: | :---: | :--- |
| **Lightweight Read APIs** (Auth me, single PO) | **$< 50\text{ ms}$** | $< 95\text{ ms}$ | Redis in-memory cache + indexed MySQL queries. |
| **Search & Catalog Query** | $< 120\text{ ms}$ | $< 250\text{ ms}$ | Server-side pagination + composite B-tree indexes. |
| **Transactional Writes** (PO create, GRN post) | $< 180\text{ ms}$ | $< 350\text{ ms}$ | Connection pooling + short-lived DB locks. |
| **Document / PDF Generation** | $< 800\text{ ms}$ | $< 1500\text{ ms}$| Decoupled background worker pool. |

---

## 2. Path to 1 Million Registered Users: Tiered Scaling Blueprint

Scaling to 1,000,000 users requires progressing through three architectural phases:

```mermaid
graph TD
    Phase1["Phase 1: Vertical Tuning (Current - 50k Users)"] --> Phase2["Phase 2: Hybrid Read/Write Split (50k - 250k Users)"]
    Phase2 --> Phase3["Phase 3: Distributed Cloud Native (250k - 1M Users)"]

    subgraph Phase1Sub ["Phase 1 Architecture"]
        LiteSpeedSingle["LiteSpeed + Express Monolith (:4040)"]
        MariaDBSingle["MariaDB 11.8 Single Instance (10 Conns)"]
        LocalFS["Local Disk /uploads"]
    end

    subgraph Phase2Sub ["Phase 2 Architecture"]
        PM2Cluster["Node.js Cluster Mode (Multi-Core Worker Pools)"]
        RedisTier["Redis 7 (Sessions, Cache, Notification Queue)"]
        MariaDBReplication["MariaDB Primary (Writes) + Read Replica"]
    end

    subgraph Phase3Sub ["Phase 3 Architecture"]
        K8sCluster["Kubernetes Pod Autoscaling (HPA)"]
        MaxScale["MariaDB MaxScale Query Router"]
        S3Storage["S3-Compatible Object Storage (Cloudflare R2) + CDN"]
    end
```

---

## 3. Database Optimization & Query Efficiency

### 3.1 Strict Server-Side Pagination
Unbounded `SELECT * FROM purchase_orders` is strictly forbidden. All collection endpoints enforce mandatory pagination:
```sql
SELECT id, po_number, supplier_id, location_id, status, grand_total, created_at
FROM purchase_orders
WHERE status = ? AND location_id = ?
ORDER BY created_at DESC
LIMIT 20 OFFSET 0;
```

### 3.2 Covering Indexes for Zero-Disk Table Scans
Queries driving the dashboard KPI numbers run purely against memory-resident indexes:
```sql
CREATE INDEX idx_po_kpi_covering ON purchase_orders (location_id, status, created_at, grand_total);
```

### 3.3 Connection Pool Sizing Equation
$$\text{Max Pool Connections} = \frac{\text{CPU Cores} \times 2 + \text{Disk Spindle Count}}{\text{Node Worker Count}}$$
On production Cloud Linux instances with 4 vCPUs, each Node worker maintains a tight pool of 10 connections, eliminating thread starvation and memory bloat.

---

## 4. Caching & Memory Management

1. **Static Master Data Invalidation**: Categories, sizes, colors, and locations are cached in application memory with a 1-hour TTL.
2. **Session Hash Caching**: Revoked token hashes are cached in a fast in-memory Set, avoiding database lookups on every single authenticated HTTP request.
3. **Streamed File Uploads**: File uploads use streaming parsers with a 10 MB buffer limit, preventing Node.js Out-Of-Memory (OOM) crashes when multiple users upload scanned PDFs simultaneously.

---

## 5. Load-Testing & Stress Benchmarks

### Benchmark Scenarios
1. **Scenario A (Normal Traffic)**: 500 concurrent users browsing catalog and orders. (Expectation: 100% requests $< 100\text{ ms}$, 0% errors).
2. **Scenario B (Peak Requisition Window - 10:00 AM IST)**: 2,500 concurrent users drafting POs and checking live tracking. (Expectation: P95 $< 250\text{ ms}$, 0% errors).
3. **Scenario C (Stress Testing to Failure)**: Ramp up traffic by 500 users/minute until error rate exceeds 1%. Identify first bottleneck (MySQL connection pool exhaustion vs CPU saturation).
