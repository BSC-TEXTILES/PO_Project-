# 11. Complete Database Entity Relationship Diagrams (ERDs)

> **Document ID**: DOC-SAAS-11  
> **Database Engine**: MariaDB 11.8.9-log / MySQL 8.x  
> **Visual Syntax**: Mermaid ER Modeling  
> **Audience**: Database Architects, Lead Developers, Data Analysts

---

## 1. Global High-Level Domain Relationships

```mermaid
erDiagram
    IDENTITY ||--o{ PROCUREMENT : creates
    MASTER_DATA ||--o{ PROCUREMENT : specifies
    PROCUREMENT ||--o{ LOGISTICS : dispatches_as
    LOGISTICS ||--o{ INVENTORY : receives_into
    PROCUREMENT ||--o{ DOCUMENTS : attaches
    IDENTITY ||--o{ AUDIT : logs
```

---

## 2. Subsystem 1: Identity, RBAC & Multi-Location Scoping

```mermaid
erDiagram
    users {
        int id PK
        string email UK
        string password_hash
        string full_name
        string phone
        boolean is_active
        boolean is_super_admin
        datetime profile_updated_at
        datetime created_at
    }
    roles {
        int id PK
        string code UK
        string name
        string description
    }
    permissions {
        int id PK
        string code UK
        string module
        string description
    }
    user_roles {
        int user_id PK, FK
        int role_id PK, FK
    }
    role_permissions {
        int role_id PK, FK
        int permission_id PK, FK
    }
    user_sessions {
        bigint id PK
        int user_id FK
        string token_hash INDEX
        string ip_address
        string user_agent
        datetime expires_at INDEX
    }
    locations {
        int id PK
        string code UK
        string name
        text address
        string gstin
    }
    user_divisions {
        int user_id PK, FK
        int division_id PK, FK
    }

    users ||--o{ user_roles : assigned
    roles ||--o{ user_roles : groups
    roles ||--o{ role_permissions : has
    permissions ||--o{ role_permissions : mapped
    users ||--o{ user_sessions : establishes
    users ||--o{ user_divisions : scoped_to
```

---

## 3. Subsystem 2: Master Data Catalog & Classification

```mermaid
erDiagram
    divisions {
        int id PK
        string code UK
        string name
    }
    departments {
        int id PK
        int division_id FK
        string code UK
        string name
        string icon
    }
    categories {
        int id PK
        int department_id FK
        int parent_category_id FK
        string name
    }
    brands {
        int id PK
        string brand_number UK
        string brand_name
        string qr_code
        string image_url
    }
    products {
        int id PK
        string sku UK
        string name
        int brand_id FK
        int category_id FK
        decimal base_price
        decimal tax_rate
        string status
    }
    product_variants {
        int id PK
        int product_id FK
        int colour_id FK
        int size_id FK
        string barcode UK
    }
    colours {
        int id PK
        string name
        string hex_code
    }
    sizes {
        int id PK
        string name
        string code
    }

    divisions ||--o{ departments : contains
    departments ||--o{ categories : contains
    categories ||--o{ categories : parent_child
    departments ||--o{ products : classifies
    brands ||--o{ products : brands
    products ||--o{ product_variants : specifies
    colours ||--o{ product_variants : colors
    sizes ||--o{ product_variants : sizes
```

---

## 4. Subsystem 3: Procurement & Tiered Approvals (AP-01)

```mermaid
erDiagram
    suppliers {
        int id PK
        string code UK
        string company_name
        string contact_person
        string phone
        string email
        string gstin
        string payment_terms
    }
    purchase_orders {
        int id PK
        string po_number UK
        int supplier_id FK
        int location_id FK
        string status INDEX
        decimal grand_total
        mediumtext qr_code
        int created_by FK
        datetime created_at INDEX
    }
    purchase_order_items {
        int id PK
        int po_id FK
        int product_id FK
        decimal quantity
        decimal unit_price
        decimal tax_rate
        decimal tax_amount
        decimal total_price
    }
    approval_instances {
        int id PK
        int po_id FK
        int current_level
        string approver_role_code
        string status
        datetime created_at
    }
    approval_actions {
        int id PK
        int instance_id FK
        int user_id FK
        string action
        text comments
        datetime created_at
    }

    suppliers ||--o{ purchase_orders : fulfills
    locations ||--o{ purchase_orders : destination
    users ||--o{ purchase_orders : drafts
    purchase_orders ||--o{ purchase_order_items : contains
    products ||--o{ purchase_order_items : ordered_item
    purchase_orders ||--o{ approval_instances : evaluates
    approval_instances ||--o{ approval_actions : records
    users ||--o{ approval_actions : executes
```

---

## 5. Subsystem 4: Logistics, Dock Intake & Inventory Ledger

```mermaid
erDiagram
    lr_tracking {
        bigint id PK
        string lr_number UK
        int po_id FK
        string transporter_code
        string current_status INDEX
        datetime dispatched_at
        datetime last_synced_at INDEX
    }
    lr_extracted_details {
        bigint id PK
        bigint lr_id FK
        string origin_city
        string destination_city
        int box_count
        decimal weight_kg
    }
    goods_receipt_notes {
        bigint id PK
        string grn_number UK
        int po_id FK
        bigint lr_id FK
        int received_by FK
        decimal total_accepted
        decimal total_damaged
        decimal total_rejected
        datetime received_at
    }
    inventory_transactions {
        bigint id PK
        int product_id FK
        int location_id FK
        string transaction_type
        decimal quantity
        decimal balance_after
        string reference_type
        bigint reference_id
        datetime created_at
    }

    purchase_orders ||--o{ lr_tracking : ships_under
    lr_tracking ||--o{ lr_extracted_details : parses
    purchase_orders ||--o{ goods_receipt_notes : intake_of
    lr_tracking ||--o{ goods_receipt_notes : transit_doc
    users ||--o{ goods_receipt_notes : inspects
    products ||--o{ inventory_transactions : adjusts
    locations ||--o{ inventory_transactions : stored_at
```

---

## 6. Subsystem 5: Document Management & Audit Trail

```mermaid
erDiagram
    documents {
        bigint id PK
        string document_uuid UK
        string document_number UK
        string document_name
        string document_category
        int po_id FK
        int supplier_id FK
        int created_by FK
        int version
        string approval_status INDEX
        date expiry_date INDEX
        string file_path
        string file_hash_sha256
        datetime created_at
    }
    document_versions {
        bigint id PK
        bigint document_id FK
        int version_number
        string file_path
        string file_hash_sha256
        int uploaded_by FK
        datetime created_at
    }
    audit_logs {
        bigint id PK
        int user_id FK
        string action
        string entity_type INDEX
        string entity_id INDEX
        mediumtext changes_json
        string ip_address
        datetime created_at INDEX
    }

    purchase_orders ||--o{ documents : references
    suppliers ||--o{ documents : kyc_of
    users ||--o{ documents : uploads
    documents ||--o{ document_versions : histories
    users ||--o{ audit_logs : triggers
```
