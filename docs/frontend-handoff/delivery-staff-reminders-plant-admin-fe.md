# Delivery staff reminders — Plant & Admin Plant (frontend handoff)

**Date:** 2026-12-10  
**Audience:** Frontend — Plant panel and **Admin → Plant** (same APIs, different URL prefix).  
**Scope:** Project manager + installer on delivery, saved contact directory, reminder schedule, **Send Reminder** to staff (email + SMS), plus existing customer reminder.

**Related:** Customer quick actions — [`frontend-delivery-quick-actions-cross-panel-api.md`](../frontend-delivery-quick-actions-cross-panel-api.md)

---

## 1. Product flow (when users touch this)

This is **not** load-planning-only and **not** before inviting freight carriers.

```text
Freight bidding (carriers bid → award / select carrier)
        ↓
Create or finalize delivery (allocation, pickup/drop, dates, load, site POC)
        ↓  ← ADD HERE: projectManager, installer, staffReminder
Save delivery (POST create and/or PATCH|PUT edit)
        ↓
[Automatic] Server emails/SMS PM + installer on schedule until delivery day
        ↓
[Optional] User clicks “Send Reminder Now” → customer + PM + installer immediately
```

**Plant** and **Admin Plant** must expose the **same** fields and actions on delivery **create**, **edit**, and **detail**.

| Panel | Role / auth | API prefix |
|--------|-------------|------------|
| Plant | `plant` JWT | `/api/plant` |
| Admin Plant | `admin` JWT (`req.plantAccessScope = admin` — all approved PO projects) | `/api/admin/plant` |

Use the prefix that matches the logged-in panel; **paths after the prefix are identical**.

**Auth header:** `Authorization: Bearer <token>`

**JSON envelope:**

```json
{ "success": true, "message": "…", "data": { } }
```

Errors: `{ "success": false, "message": "…" }` with HTTP `400` | `403` | `404`.

---

## 2. Data model (on `Delivery`)

Stored on the shared `Delivery` document. Omitted fields on create get schema defaults.

### 2.1 `projectManager` / `installer` (embedded contact)

| Field | Type | Required | Notes |
|--------|------|----------|--------|
| `directoryContactId` | MongoId \| null | No | Set when picked from directory or after upsert |
| `name` | string | No* | *At least one of name / phone / email needed for reminders |
| `phone` | string | No | E.164 recommended, e.g. `+15551234567` |
| `email` | string | No | Lowercased server-side |

**Clearing on edit:** send `"projectManager": {}` (or `"installer": {}`). Do **not** send `null` — validation rejects it with `400`. Omitting the key leaves the saved contact unchanged.

### 2.2 `staffReminder`

| Field | Type | Default | Notes |
|--------|------|---------|--------|
| `enabled` | boolean | `true` | `false` disables automated staff reminders |
| `daysBeforeStart` | number | `3` | 1–60; used when `dailyUntilDelivery` is true |
| `dailyUntilDelivery` | boolean | `true` | If true: remind every calendar day from `daysBeforeStart` through **delivery day** (inclusive) |
| `reminderDayOffsets` | number[] | `[3, 2, 1]` | Used only when `dailyUntilDelivery` is **false** (e.g. only D-3, D-2, D-1) |
| `channels.email` | boolean | `true` | |
| `channels.sms` | boolean | `true` | Requires Twilio on server |

**Example — “3 days, daily until delivery” (manager default):**

```json
{
  "staffReminder": {
    "enabled": true,
    "daysBeforeStart": 3,
    "dailyUntilDelivery": true,
    "channels": { "email": true, "sms": true }
  }
}
```

**Example — only 3, 2, 1 days before (not on delivery day):**

```json
{
  "staffReminder": {
    "enabled": true,
    "dailyUntilDelivery": false,
    "reminderDayOffsets": [3, 2, 1]
  }
}
```

### 2.3 What staff receive (automatic + manual)

Email/SMS body includes: project name, job id, site address, delivery date/time, supplier (shipper vendor), load description, unloading contact (installer), on-site contact (`siteContact` / `receivingPoc`).

---

## 3. URL map (Plant vs Admin Plant)

Replace `{prefix}` with `/api/plant` or `/api/admin/plant`.

| Action | Method | Path |
|--------|--------|------|
| Create freight delivery | `POST` | `{prefix}/deliveries` |
| Edit delivery | `PATCH` or `PUT` | `{prefix}/deliveries/:deliveryId` |
| Delivery detail | `GET` | `{prefix}/deliveries/:deliveryId/detail` |
| Send Reminder Now | `POST` | `{prefix}/deliveries/:deliveryId/send-reminder` |
| List saved PM/installer contacts | `GET` | `{prefix}/delivery-staff-contacts` |
| Save contact to directory | `POST` | `{prefix}/delivery-staff-contacts` |

`:deliveryId` = Mongo `_id` (not `deliveryNumber`).

---

## 4. Contact directory (autocomplete)

Contacts are **upserted automatically** when create/update delivery includes `projectManager` / `installer` with email or name+phone. Optional explicit save for admin maintenance.

### 4.1 List contacts

```http
GET {prefix}/delivery-staff-contacts?role=project_manager&search=jane
GET {prefix}/delivery-staff-contacts?role=installer
```

| Query | Required | Values |
|--------|----------|--------|
| `role` | No | `project_manager` \| `installer` |
| `search` | No | Substring match on name, email, phone |

**Response `200`:**

```json
{
  "success": true,
  "message": "Success",
  "data": {
    "contacts": [
      {
        "_id": "674a1b2c3d4e5f6789012345",
        "role": "installer",
        "name": "Bob Installer",
        "phone": "+15551230002",
        "email": "bob@example.com",
        "lastUsedAt": "2026-12-10T08:00:00.000Z",
        "createdAt": "2026-12-01T10:00:00.000Z",
        "updatedAt": "2026-12-10T08:00:00.000Z"
      }
    ]
  }
}
```

### 4.2 Create / upsert contact

```http
POST {prefix}/delivery-staff-contacts
Content-Type: application/json

{
  "role": "project_manager",
  "name": "Jane PM",
  "phone": "+15551230001",
  "email": "jane@company.com"
}
```

**Response `200`:**

```json
{
  "success": true,
  "message": "Contact saved",
  "data": {
    "contact": {
      "_id": "674a1b2c3d4e5f6789012346",
      "role": "project_manager",
      "name": "Jane PM",
      "phone": "+15551230001",
      "email": "jane@company.com",
      "lastUsedAt": "2026-12-10T09:00:00.000Z",
      "createdAt": "2026-12-10T09:00:00.000Z",
      "updatedAt": "2026-12-10T09:00:00.000Z"
    }
  }
}
```

**Picker UX:** On select, send `directoryContactId` plus `name` / `phone` / `email` on delivery save:

```json
"projectManager": {
  "directoryContactId": "674a1b2c3d4e5f6789012346",
  "name": "Jane PM",
  "phone": "+15551230001",
  "email": "jane@company.com"
}
```

---

## 5. Create delivery

Used after bidding when creating the freight/delivery record (plus existing freight fields).

```http
POST {prefix}/deliveries
Content-Type: application/json
```

**Body (minimum + staff fields):**

```json
{
  "leadId": "6ae2f9ad092ad19ea4e41889",
  "description": "",
  "loadDescription": "Bundle 1 — wall panels",
  "pickupLocation": "Plant yard",
  "deliveryLocation": "123 Jobsite Rd, Austin, TX",
  "deliveryDate": "2026-12-20T00:00:00.000Z",
  "timeWindowStart": "08:00",
  "timeWindowEnd": "12:00",
  "receivingPoc": "Site foreman",
  "pickupContactPhone": "+15559876543",
  "projectManager": {
    "name": "Jane PM",
    "phone": "+15551230001",
    "email": "jane@company.com"
  },
  "installer": {
    "name": "Bob Installer",
    "phone": "+15551230002",
    "email": "bob@company.com"
  },
  "staffReminder": {
    "enabled": true,
    "daysBeforeStart": 3,
    "dailyUntilDelivery": true,
    "channels": { "email": true, "sms": true }
  }
}
```

**Response `201`:**

```json
{
  "success": true,
  "message": "Freight request created",
  "data": {
    "delivery": {
      "_id": "6b1a5cbb851a9be9133b2402",
      "leadId": "6ae2f9ad092ad19ea4e41889",
      "deliveryNumber": "DEL-2026-0042",
      "status": "draft",
      "loadDescription": "Bundle 1 — wall panels",
      "deliveryLocation": "123 Jobsite Rd, Austin, TX",
      "deliveryDate": "2026-12-20T00:00:00.000Z",
      "timeWindowStart": "08:00",
      "timeWindowEnd": "12:00",
      "projectManager": {
        "directoryContactId": "674a1b2c3d4e5f6789012346",
        "name": "Jane PM",
        "phone": "+15551230001",
        "email": "jane@company.com"
      },
      "installer": {
        "directoryContactId": "674a1b2c3d4e5f6789012347",
        "name": "Bob Installer",
        "phone": "+15551230002",
        "email": "bob@company.com"
      },
      "staffReminder": {
        "enabled": true,
        "daysBeforeStart": 3,
        "dailyUntilDelivery": true,
        "reminderDayOffsets": [3, 2, 1],
        "channels": { "email": true, "sms": true }
      },
      "createdAt": "2026-12-10T10:00:00.000Z",
      "updatedAt": "2026-12-10T10:00:00.000Z"
    }
  }
}
```

| HTTP | When |
|------|------|
| `403` | Plant user: no approved PO for `leadId`. Admin plant: no approved PO for project. |
| `404` | Invalid `leadId` |

---

## 6. Update delivery

Send only fields that changed. Staff fields can be updated anytime edit is allowed (same rules as other delivery fields for locked/cancelled statuses).

```http
PATCH {prefix}/deliveries/:deliveryId
Content-Type: application/json

{
  "deliveryDate": "2026-12-22T00:00:00.000Z",
  "installer": {
    "name": "New Installer",
    "phone": "+15551239999",
    "email": "new.installer@company.com"
  },
  "staffReminder": {
    "daysBeforeStart": 5,
    "dailyUntilDelivery": true
  }
}
```

**Response `200`:**

```json
{
  "success": true,
  "message": "Freight request updated",
  "data": {
    "delivery": { }
  }
}
```

(`data.delivery` is the full updated Mongoose document.)

---

## 7. Delivery detail (read for form + display)

```http
GET {prefix}/deliveries/:deliveryId/detail
```

**Response `200` (staff-related excerpt):**

```json
{
  "success": true,
  "message": "Success",
  "data": {
    "delivery": {
      "deliveryId": "6b1a5cbb851a9be9133b2402",
      "deliveryNumber": "DEL-2026-0042",
      "status": "scheduled",
      "project": {
        "leadId": "6ae2f9ad092ad19ea4e41889",
        "projectName": "Twin Creek Storage",
        "jobId": "2026-0142"
      },
      "deliverySchedule": {
        "deliveryDate": "2026-12-20T00:00:00.000Z",
        "timeWindow": "08:00 - 12:00",
        "timeWindowStart": "08:00",
        "timeWindowEnd": "12:00",
        "dropoffAddress": "123 Jobsite Rd, Austin, TX"
      },
      "deliveryInformation": {
        "description": "Bundle 1 — wall panels"
      },
      "shipperDetails": {
        "vendorName": "Acme Metals",
        "contactName": "",
        "phone": "",
        "email": ""
      },
      "receivingPocDetails": {
        "receivingPoc": "Site foreman",
        "pickupContactPhone": "+15559876543",
        "receivingPocEmail": "",
        "siteContact": {
          "contactName": "",
          "contactTitle": "",
          "phone": "",
          "email": "",
          "availableHours": "",
          "notes": ""
        }
      },
      "projectManager": {
        "directoryContactId": "674a1b2c3d4e5f6789012346",
        "name": "Jane PM",
        "phone": "+15551230001",
        "email": "jane@company.com"
      },
      "installer": {
        "directoryContactId": "674a1b2c3d4e5f6789012347",
        "name": "Bob Installer",
        "phone": "+15551230002",
        "email": "bob@company.com"
      },
      "staffReminder": {
        "enabled": true,
        "daysBeforeStart": 3,
        "dailyUntilDelivery": true,
        "reminderDayOffsets": [3, 2, 1],
        "channels": { "email": true, "sms": true }
      }
    }
  }
}
```

---

## 8. Send Reminder Now

Same button on Plant and Admin Plant delivery detail / calendar quick actions.

```http
POST {prefix}/deliveries/:deliveryId/send-reminder
Content-Type: application/json

{
  "message": "Optional custom line prepended for customer + staff copy"
}
```

| Body field | Alias | Notes |
|------------|--------|--------|
| `message` | — | Optional |
| `note` | `message` | Either accepted |

**Behavior:**

| Channel | Recipient |
|---------|-----------|
| Email | Customer (existing confirmation template) |
| SMS | Site/customer phone chain (unchanged) |
| In-app | Customer notification |
| Email + SMS | **Project manager** (full staff template) |
| Email + SMS | **Installer** (full staff template) |

**Response `200`:**

```json
{
  "success": true,
  "message": "Delivery reminder sent",
  "data": {
    "deliveryId": "6b1a5cbb851a9be9133b2402",
    "channels": {
      "email": true,
      "sms": false,
      "inApp": true,
      "staff": {
        "projectManager": {
          "email": true,
          "sms": true
        },
        "installer": {
          "email": true,
          "sms": true
        }
      }
    }
  }
}
```

Each boolean = that send was attempted and succeeded. `false` = missing phone/email, Twilio/SMTP off, or send failed (customer SMS often `false` if no customer/site phone).

| HTTP | When |
|------|------|
| `400` | Cancelled / already delivered / **no** channel succeeded (customer + staff all unavailable) |
| `403` | No project access |
| `404` | Unknown delivery |

**UI:** Toast from `message`; show sub-status for `channels.staff` so ops knows PM/installer were pinged.

---

## 9. Automated reminders (no frontend call)

- Runs on server every **~15 minutes** (timezone **America/Chicago**).
- Requires: `deliveryDate` set, `staffReminder.enabled !== false`, status not `draft` | `cancelled` | `delivered`, PM/installer with email and/or phone.
- At most **one email and one SMS per person per calendar day** per delivery.

Frontend only needs to **save** `staffReminder` + contacts on create/edit; no cron/webhook.

---

## 10. Plant vs Admin Plant implementation checklist

Use one shared form component; only change `API_PREFIX`:

```typescript
const API_PREFIX =
  user.role === 'admin' && isAdminPlantSection
    ? '/api/admin/plant'
    : '/api/plant';
```

- [ ] **Delivery create/edit** (post-bidding screen): PM, installer, reminder start days, daily-until-delivery toggle, channel toggles (optional advanced: `reminderDayOffsets`).
- [ ] **Typeahead** from `GET {prefix}/delivery-staff-contacts?role=…&search=`.
- [ ] **Detail** load from `GET …/detail`; bind `projectManager`, `installer`, `staffReminder`.
- [ ] **Send Reminder** → `POST …/send-reminder`; display `data.channels.staff`.
- [ ] **E.164** phones in inputs; validate email format client-side.
- [ ] **Defaults** on new delivery: `daysBeforeStart: 3`, `dailyUntilDelivery: true`, `enabled: true`.

---

## 11. Panels **not** in this handoff

| Panel | Notes |
|--------|--------|
| Construction / Admin construction calendar | `POST` create accepts same staff JSON; no `send-reminder` route; detail may not expose all fields — use Plant APIs for full flow if needed. |
| Account / Customer | No staff reminder APIs. |

---

## 12. Local QA script (backend)

```bash
node scripts/test-delivery-staff-reminders-local.js
```

See script header for `DELIVERY_STAFF_TEST_*` and `ADMIN_LOGIN_*` env vars.