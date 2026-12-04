# DocuSign contract signing — flow & API (frontend handoff)

**Date:** 1 Dec 2026  
**Panels:** Admin, Sales, Customer portal  
**Auth:** `Authorization: Bearer <accessToken>` on all routes below except webhook  
**Related:** [docusign-contract-signing-api-fe.md](./2026-11-23/docusign-contract-signing-api-fe.md), [docusign-contract-signing-ux-for-figma.md](./2026-11-23/docusign-contract-signing-ux-for-figma.md), [docusign-vs-contract-upload-fe.md](./2026-11-23/docusign-vs-contract-upload-fe.md)

---

## Summary

| Topic | Answer |
|-------|--------|
| **Signing method** | **Email only** — DocuSign emails the customer (and optional company signer). Customer signs on **DocuSign’s website**, not in your iframe. |
| **Our app** | Builds PDF from quote/lead → creates DocuSign envelope → tracks status → on **completed**, stores signed PDF on the lead. |
| **Customer portal** | Read-only **status** (`GET …/contract`). No “Sign here” button in-app; customer uses the **email link**. |
| **Fallback** | Manual upload still works: `POST /api/upload/leads/:leadId/agreement` with S3 URL. |
| **Embedded / iframe** | **Not implemented** — do not build DocuSign embed for v1. |

---

## End-to-end flow (email signing)

```mermaid
sequenceDiagram
  participant Staff as Admin / Sales UI
  participant API as Mr Storage API
  participant DS as DocuSign
  participant Cust as Customer email
  participant S3 as S3

  Staff->>API: POST /leads/:leadId/contract/send
  API->>API: Build agreement PDF from lead + quote
  API->>DS: Create envelope (customer signer, optional company #2)
  DS->>Cust: Email "Review & Sign"
  API-->>Staff: 201 data.signature status=sent

  Cust->>DS: Open email, sign in DocuSign
  DS->>API: Connect webhook POST /api/docusign/webhook
  API->>DS: Refresh envelope (GET status)
  DS-->>API: completed
  API->>S3: Store combined signed PDF
  API->>API: Append lead.documents type=contract

  Staff->>API: GET /leads/:leadId/contract or /agreement
  API-->>Staff: signature.completed + signedPdfUrl
```

### What the customer receives

1. **DocuSign** sends email to `signerEmail` (not sent by your SMTP directly).
2. Email contains a **Review Document** link → DocuSign hosted signing.
3. If `companySigner` was set, after the customer signs, DocuSign emails the **company** signer (routing order 2).
4. Optional **CC** recipients (`cc` array) receive copies — they do not sign.

### What staff does in UI

1. Open project **Agreement** tab with lead that has a quote (PDF content comes from backend).
2. Confirm **signer name + email** (defaults from customer on lead — **email required** before send).
3. **Send** → show status badge from `data.signature`.
4. Poll or refetch on focus: `GET …/contract` (backend refreshes open envelopes from DocuSign).
5. **Remind** / **Void** while open; **Download** when `completed`.

---

## API envelope

```json
{ "success": true, "message": "…", "data": { } }
```

```json
{ "success": false, "message": "Human-readable error" }
```

---

## Endpoints overview

| Who | Action | Method | Path |
|-----|--------|--------|------|
| Admin | Status only | `GET` | `/api/admin/leads/:leadId/contract` |
| Admin | Send | `POST` | `/api/admin/leads/:leadId/contract/send` |
| Admin | Remind | `POST` | `/api/admin/leads/:leadId/contract/remind` |
| Admin | Void | `POST` | `/api/admin/leads/:leadId/contract/void` |
| Admin | Resend / fix email | `POST` | `/api/admin/leads/:leadId/contract/resend` |
| Admin | Agreement file + status | `GET` | `/api/admin/leads/:leadId/agreement` |
| Sales | Same as admin | same | `/api/sales/leads/:leadId/…` |
| Customer | Status (no void) | `GET` | `/api/customer/projects/:leadId/contract` |
| Customer | Agreement + status | `GET` | `/api/customer/projects/:leadId` agreement via project agreement route if used |
| — | DocuSign Connect | `POST` | `/api/docusign/webhook` (no JWT; HMAC secret) |

**Sales access:** all sales contract routes require the lead **`assignedSales`** = logged-in sales user (same as other sales lead APIs).

---

## `signature` object (shared shape)

Returned on contract GET, agreement GET, and after send/remind/void/resend.

### Not sent yet (`GET` when no envelope)

```json
{
  "success": true,
  "message": "Success",
  "data": {
    "signature": {
      "status": "not_sent",
      "statusLabel": "Not sent",
      "signerName": "",
      "signerEmail": "",
      "documentName": "Fabrication & Supply Agreement",
      "signedPdfUrl": "",
      "canSend": true,
      "canRemind": false,
      "canVoid": false,
      "canDownload": false
    }
  }
}
```

### After send (**201** on POST send)

```json
{
  "success": true,
  "message": "Contract sent via DocuSign",
  "data": {
    "signature": {
      "envelopeId": "a1b2c3d4-…",
      "status": "sent",
      "statusLabel": "Sent",
      "signerName": "Jane Smith",
      "signerEmail": "jane@example.com",
      "ccEmails": ["ops@steelbuildingdepot.com"],
      "companySignerName": "Travis Overhue",
      "companySignerEmail": "travis@example.com",
      "message": "Please review and sign the fabrication agreement.",
      "signers": [
        { "role": "customer", "name": "Jane Smith", "email": "jane@example.com", "recipientId": "1", "status": "sent" },
        { "role": "company", "name": "Travis Overhue", "email": "travis@example.com", "recipientId": "2", "status": "sent" }
      ],
      "documentName": "Fabrication & Supply Agreement",
      "sentAt": "2026-11-21T12:00:00.000Z",
      "deliveredAt": null,
      "viewedAt": null,
      "completedAt": null,
      "declinedAt": null,
      "voidedAt": null,
      "declineReason": "",
      "voidReason": "",
      "signedPdfUrl": "",
      "updatedAt": "2026-11-21T12:00:00.000Z",
      "canSend": false,
      "canRemind": true,
      "canVoid": true,
      "canDownload": false
    }
  }
}
```

### Completed

- `status`: `"completed"`, `statusLabel`: `"Signed"`
- `signedPdfUrl`: HTTPS URL to combined signed PDF (also added to lead `documents` as `type: "contract"`)
- `canDownload`: `true`, `canRemind` / `canVoid`: `false`

### Customer portal GET

`GET /api/customer/projects/:leadId/contract` — same `signature` object; **`canVoid` is removed** from the payload (customers cannot void).

---

## Status machine (UI badges & buttons)

| `status` | `statusLabel` | Meaning | Staff actions |
|----------|---------------|---------|----------------|
| `not_sent` | Not sent | No envelope | **Send** if `canSend` |
| `sent` | Sent | DocuSign emailed customer | Remind, Void |
| `delivered` | Delivered | Email reached inbox | Remind, Void |
| `viewed` | Opened | Customer opened in DocuSign | Remind, Void |
| `completed` | Signed | Fully signed | Download `signedPdfUrl` |
| `declined` | Declined | Customer declined | Show `declineReason`; **Send again** (new envelope after void or via resend rules) |
| `voided` | Voided | Staff voided | **Send again** |
| `expired` | Expired | Envelope expired | **Send again** |

**Rules**

- `canSend` is false while an envelope is **open** (`sent` / `delivered` / `viewed`) or already **completed**.
- To send a **new** contract while one is open: **Void** first, then **Send**.
- `GET …/contract` calls DocuSign refresh for open envelopes — safe to poll every 30–60s on agreement screen.

---

## Request bodies

### Send — `POST …/contract/send`

```http
POST /api/admin/leads/507f1f77bcf86cd799439011/contract/send
Authorization: Bearer …
Content-Type: application/json
```

```json
{
  "signerName": "Jane Smith",
  "signerEmail": "jane@example.com",
  "message": "Please review and sign the fabrication agreement.",
  "cc": ["ops@example.com", "billing@example.com"],
  "companySigner": {
    "name": "Travis Overhue",
    "email": "travis@example.com"
  }
}
```

| Field | Required | Notes |
|-------|----------|--------|
| `signerName` | Default from customer | Both name and email required after defaults |
| `signerEmail` | Default from `customer.email` | Must be valid email |
| `message` | Optional | DocuSign email body |
| `cc` | Optional | String array **or** comma-separated string in one field |
| `companySigner` | Optional | Signs **second** after customer |

Empty body `{}` is allowed if customer has **first name + email** on file.

### Remind — `POST …/contract/remind`

No body. Triggers DocuSign resend notification for open envelope.

**200** — same `data.signature` shape (status may still be `sent`).

### Void — `POST …/contract/void`

```json
{ "reason": "Wrong email address" }
```

Also accepts `voidReason`. Required for audit; shown in `signature.voidReason`.

### Resend — `POST …/contract/resend`

Same JSON as **send**.

| Current status | Behavior |
|----------------|----------|
| Open (`sent` / `delivered` / `viewed`) | Updates signer on same envelope + DocuSign resend email |
| `voided` / `declined` / `expired` / none | Creates **new** envelope (same as send) |

---

## Agreement screen (file + DocuSign)

Prefer one load for the Agreement tab:

```http
GET /api/admin/leads/:leadId/agreement
GET /api/sales/leads/:leadId/agreement
GET /api/admin/customers/:customerId/projects/:leadId/agreement
```

**200 example**

```json
{
  "success": true,
  "message": "Success",
  "data": {
    "leadId": "507f1f77bcf86cd799439011",
    "customerId": "507f191e810c19729b860ea1",
    "projectName": "80x100 PEMB",
    "projectId": "2026-1234",
    "jobId": "2026-1234",
    "agreement": {
      "_id": "…",
      "url": "https://bucket.s3…/contracts/….pdf",
      "fileName": "Signed Fabrication & Supply Agreement.pdf",
      "name": "Signed Fabrication & Supply Agreement.pdf",
      "type": "contract",
      "uploadedAt": "2026-11-22T09:00:00.000Z",
      "uploadedBy": { "_id": "…", "name": "Admin User", "email": "…", "role": "admin" }
    },
    "agreementUploadedAt": "2026-11-22T09:00:00.000Z",
    "signature": { "...": "same as GET /contract" }
  }
}
```

- Before signing: `agreement` may be **null**; rely on `signature` for DocuSign state.
- After **completed**: `agreement.url` and `signature.signedPdfUrl` should match the stored contract PDF.

---

## Manual upload fallback (no DocuSign)

1. Upload file via existing upload/S3 presign flow.
2. `POST /api/upload/leads/:leadId/agreement`

```json
{
  "url": "https://…s3…/file.pdf",
  "name": "Signed agreement.pdf"
}
```

Use when client signs offline or DocuSign is not configured. Does not create `ContractEnvelope` rows.

---

## Errors (common)

| HTTP | `message` (examples) |
|------|----------------------|
| 400 | `DocuSign is not configured…` |
| 400 | `Signer name and email are required` |
| 400 | `A contract is already out for signature. Void it before sending another.` |
| 400 | `This contract is already signed.` |
| 400 | `There is no open contract to remind` |
| 403 | `Access denied` (sales, unassigned lead) |
| 404 | `Lead not found` / `No contract has been sent` |

```json
{
  "success": false,
  "message": "A contract is already out for signature. Void it before sending another."
}
```

---

## Webhook (backend only — FE awareness)

- **URL:** `POST /api/docusign/webhook`
- **Auth:** `X-DocuSign-Signature-1` HMAC (`DOCUSIGN_CONNECT_SECRET`) — configured in DocuSign Connect, not in the SPA.
- Updates envelope status; pulls signed PDF when completed.
- **FE:** do not call webhook. If webhook is slow, **GET …/contract** still refreshes from DocuSign.

---

## Frontend checklist

- [ ] Agreement tab: load `GET …/agreement` (or `GET …/contract` if file section is separate).
- [ ] Send form: `signerEmail` required; prefill from lead customer.
- [ ] Show `statusLabel` badge; bind buttons to `canSend` / `canRemind` / `canVoid` / `canDownload`.
- [ ] Copy for customers: *“Check your email from DocuSign to sign.”*
- [ ] Do **not** embed DocuSign iframe.
- [ ] After `completed`, use `agreement.url` or `signedPdfUrl` for download/preview.
- [ ] Handle `declineReason` on declined state.
- [ ] Sales: hide actions on 403 / unassigned leads.

---

## Test plan

1. Send with valid email → status `sent`, customer receives DocuSign email.
2. Open DocuSign link → status moves to `viewed`/`delivered` on refresh.
3. Complete signing → `completed`, `signedPdfUrl` populated, agreement API shows contract doc.
4. Void while open → `voided`, then send again.
5. Remind while open → no error; customer gets another DocuSign notification.
6. Customer portal GET contract → same status, no `canVoid`.
7. Missing customer email → send returns 400.