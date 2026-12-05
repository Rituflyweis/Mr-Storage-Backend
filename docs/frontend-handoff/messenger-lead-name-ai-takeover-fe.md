# Messenger leads — edit customer name & take over from Sam (FE handoff)

**Date:** 30 Nov 2026  
**Panels:** Admin, Sales  
**Auth:** `Authorization: Bearer <accessToken>`  
**Related:** `docs/frontend-handoff/facebook-messenger-admin-chat-fe.md`, `docs/frontend-handoff/optional-email-phone-admin-sales.md`, `docs/meta-messenger-name-only-setup.md`

Until Meta approves **Business Asset User Profile Access**, Messenger customers often have **no** `firstName` / `lastName` from Facebook. Staff need to **edit the name on the lead** and optionally **take over the thread** so Sam stops replying and the lead is marked **hot**.

---

## What to build

| UI | Behavior |
|----|----------|
| Lead detail / Open Chat header | **Edit name** — first + last name (Messenger leads with blank or placeholder names). |
| Open Chat toolbar | **Take over from Sam** — stops AI on this lead; default **hot** temperature. |
| After takeover | Hide “Sam is responding” / disable expecting AI replies; `isAiActive` is false. Staff can still send via `sales_message`. |
| Lead list | Refresh row after name edit or takeover (socket `lead_list_updated` or poll). |

**Existing behavior still works:** the first `sales_message` also sets `isStaffChatActive` and stops Sam. The new **ai-takeover** API is for a button **without** sending a message first.

**Quote-ready / sales assignment:** `isHandedToSales` and auto-assign **do not** stop Sam. `isAiActive` stays **true** until `isStaffChatActive` (staff message or ai-takeover).

---

## Envelope

All responses use the standard API wrapper:

```json
{
  "success": true,
  "message": "…",
  "data": { }
}
```

Errors:

```json
{
  "success": false,
  "message": "Access denied"
}
```

| HTTP | Typical `message` |
|------|-------------------|
| 400 | `firstName cannot be empty`, `At least one of firstName or lastName is required`, `Chat has ended` |
| 403 | `Access denied` (sales, unassigned lead) |
| 404 | `Lead not found`, `Customer not found` |

---

## 1. Edit customer name (by lead)

Preferred from Open Chat when you already have `leadId`.

| Panel | Method | Path |
|-------|--------|------|
| Admin | `PUT` | `/api/admin/leads/:leadId/customer-name` |
| Sales | `PUT` | `/api/sales/leads/:leadId/customer-name` |

`:leadId` — MongoDB ObjectId of the **lead** (project), not `customerId`.

### Request body

| Field | Type | Required | Rules |
|-------|------|----------|--------|
| `firstName` | string | One of `firstName` / `lastName` required | If sent, non-empty after trim |
| `lastName` | string | Optional | May be `""` to clear last name |

```http
PUT /api/admin/leads/507f1f77bcf86cd799439011/customer-name
Authorization: Bearer eyJhbGciOi…
Content-Type: application/json

{
  "firstName": "Maria",
  "lastName": "Garcia"
}
```

**First name only:**

```json
{ "firstName": "Maria" }
```

**Clear last name:**

```json
{ "lastName": "" }
```

### Success response (200)

```json
{
  "success": true,
  "message": "Success",
  "data": {
    "leadId": "507f1f77bcf86cd799439011",
    "customer": {
      "_id": "507f191e810c19729b860ea1",
      "customerId": "CUS-00042",
      "firstName": "Maria",
      "lastName": "Garcia",
      "email": "",
      "phone": {},
      "source": "messenger",
      "facebookPsid": "29680586934885264",
      "isActive": true,
      "createdAt": "2026-11-28T10:00:00.000Z",
      "updatedAt": "2026-11-30T07:30:00.000Z"
    }
  }
}
```

`email` / `phone` may be absent — see optional contact doc. `password` is never returned.

### Access

- **Admin:** any lead.
- **Sales:** lead must be **assigned** to the logged-in sales user (`assignedSales`).

---

## 2. Edit customer name (by customer id)

Use on customer profile / global customer edit. Supports `lastName` plus existing email/phone rules.

| Panel | Method | Path |
|-------|--------|------|
| Admin | `PUT` | `/api/admin/customers/:customerId` |
| Sales | `PUT` | `/api/sales/customers/:customerId` |

```http
PUT /api/admin/customers/507f191e810c19729b860ea1
Content-Type: application/json

{
  "firstName": "Maria",
  "lastName": "Garcia"
}
```

At least one of `firstName`, `lastName`, `email`, `phone` must be sent.

### Success response (200)

```json
{
  "success": true,
  "message": "Success",
  "data": {
    "customer": {
      "_id": "507f191e810c19729b860ea1",
      "customerId": "CUS-00042",
      "firstName": "Maria",
      "lastName": "Garcia"
    }
  }
}
```

**Open Chat:** `PUT …/leads/:leadId/customer-name` (name only).  
**Lead edit form:** same names via `PUT …/leads/:leadId` with `firstName` / `lastName` alongside project fields (admin + sales).

---

## 3. Take over from Sam (stop AI + mark hot)

| Panel | Method | Path |
|-------|--------|------|
| Admin | `PUT` | `/api/admin/leads/:leadId/ai-takeover` |
| Sales | `PUT` | `/api/sales/leads/:leadId/ai-takeover` |

### Request body

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `markHot` | boolean | `true` | Set lead temperature to **hot** with manual override (`temperatureManual: true`) |

```http
PUT /api/admin/leads/507f1f77bcf86cd799439011/ai-takeover
Authorization: Bearer eyJhbGciOi…
Content-Type: application/json

{}
```

**Take over without changing temperature** (rare):

```json
{ "markHot": false }
```

### Success response (200)

```json
{
  "success": true,
  "message": "AI takeover active — staff owns this thread",
  "data": {
    "status": {
      "leadId": "507f1f77bcf86cd799439011",
      "isChatEnded": false,
      "chatEndedAt": null,
      "chatEndedBy": null,
      "isStaffChatActive": true,
      "isHandedToSales": false,
      "isAiActive": false,
      "canCustomerSend": true,
      "canStaffSend": true,
      "isCustomerOnline": true,
      "channel": "facebook",
      "leadOnlineAt": "2026-11-30T07:25:00.000Z",
      "leadLastSeenAt": "2026-11-30T07:25:00.000Z",
      "customerOnline": {
        "isOnline": true,
        "onlineAt": "2026-11-30T07:25:00.000Z",
        "lastSeenAt": "2026-11-30T07:25:00.000Z"
      }
    },
    "wasAiActive": true,
    "temperature": "hot",
    "temperatureManual": true
  }
}
```

| Field | Meaning |
|-------|---------|
| `status.isAiActive` | `false` — Sam / website AI will not reply on this lead |
| `status.isStaffChatActive` | `true` — staff-owned thread |
| `status.channel` | `"facebook"` for Messenger; `"website"` for web chat |
| `wasAiActive` | `true` if AI was still on before this call (first takeover) |
| `temperature` | `"hot"` when `markHot` default was used |
| `temperatureManual` | `true` — AI re-score will not overwrite temperature |

### Effect on messaging

| Channel | After takeover |
|---------|----------------|
| **Facebook Messenger** | Incoming customer messages are saved; **Sam does not reply**. Staff use `sales_message` (socket). |
| **Website chat** | Same — `processCustomerMessage` skips AI when `isStaffChatActive`. |

Does **not** set `isHandedToSales` unless you use your existing handoff/assign flows.

### Errors

| Case | HTTP | `message` |
|------|------|-----------|
| Chat ended | 400 | `Chat has ended` |
| Sales, unassigned lead | 403 | `Access denied` |

---

## 4. Chat status (reference)

Use before/after takeover to drive the UI.

| Panel | Method | Path |
|-------|--------|------|
| Admin / Sales | `GET` | `/api/admin/leads/:leadId/chat-status` or `/api/sales/leads/:leadId/chat-status` |

```json
{
  "success": true,
  "message": "Success",
  "data": {
    "leadId": "507f1f77bcf86cd799439011",
    "isStaffChatActive": false,
    "isHandedToSales": false,
    "isAiActive": true,
    "channel": "facebook"
  }
}
```

**Show “Sam is handling this chat”** when `isAiActive === true` and chat not ended.

**Show “You’re handling this chat”** when `isStaffChatActive === true` or after successful `ai-takeover`.

---

## Socket events (admin namespace `/admin`)

Join room: `join_lead` with `leadId` (existing Open Chat flow).

| Event | When | Payload hint |
|-------|------|----------------|
| `staff_chat_active` | Takeover (API or first staff message) | Same fields as `status` in ai-takeover + `intervenedBy`, `staffName` |
| `chat_status` | Lifecycle updates | Chat status object |
| `lead_list_updated` | Name edit or takeover | Refetch list row or detail; takeover may include score/temperature |
| `new_message` | Unchanged | Still use for thread |

On `staff_chat_active`, set local state: `isAiActive = false`, `isStaffChatActive = true`.

---

## Lead detail view (Admin & Sales)

`GET /api/admin/leads/:leadId/detail` and `GET /api/sales/leads/:leadId/detail` now include:

| Field | Use |
|-------|-----|
| `customer.firstName` / `customer.lastName` | Pre-fill **Edit name** (Messenger often blank last name) |
| `chatControl.isAiActive` | Sam still replying when `true` |
| `chatControl.canTakeOverFromAi` | Show **Take over from Sam** when `true` |
| `chatControl.isStaffChatActive` | After takeover — show “You’re handling this chat” |
| `chatControl.channel` | `"facebook"` \| `"website"` — header chip |
| `lead.leadScoring.temperature` | After takeover, expect `"hot"` if default `ai-takeover` body |

**Example `chatControl` on detail:**

```json
{
  "isChatEnded": false,
  "isStaffChatActive": false,
  "isHandedToSales": false,
  "isAiActive": true,
  "canTakeOverFromAi": true,
  "canEditCustomerName": true,
  "channel": "facebook"
}
```

| Action | API |
|--------|-----|
| Save name | `PUT …/leads/:leadId/customer-name` |
| Take over + hot | `PUT …/leads/:leadId/ai-takeover` with `{}` |

Hide **Take over** when `canTakeOverFromAi === false` (already taken, handed to sales, or chat ended).

---

## Suggested UI flows

### Messenger name missing

1. Open Chat loads `GET …/detail` — `customer.firstName` empty or list shows **Customer** in history.
2. **Edit name** modal → `PUT …/leads/:leadId/customer-name`.
3. Update header from `data.customer.firstName` / `lastName`.

### Priority lead, human only

1. User clicks **Take over from Sam**.
2. `PUT …/ai-takeover` with `{}`.
3. On success: use `data.status` for header chips; show **Hot** from `data.temperature`.
4. Enable compose; staff sends via existing `sales_message`.

---

## Frontend checklist

- [ ] Name edit on lead (Messenger blank name case).
- [ ] **Take over** button calls `ai-takeover`; disable when `!isAiActive` or chat ended.
- [ ] Listen for `staff_chat_active` / refresh `chat-status` after takeover.
- [ ] Lead list temperature badge updates to **hot** after default takeover.
- [ ] Sales: handle **403** on unassigned leads (hide actions or show assign first).
- [ ] Do not show literal **Facebook** as stored name — treat empty and let staff edit.

---

## Related temperature API

Manual temperature without takeover:

`PUT /api/admin/leads/:leadId/temperature`  
Body: `{ "temperature": "hot" | "warm" | "cold" }`

Takeover with default `markHot: true` already sets **hot**; you usually do not need a second temperature call.

---

## Test plan

1. Messenger lead with empty name → edit name → header and list show new name.
2. While `isAiActive` true, customer messages on Facebook → Sam replies.
3. `ai-takeover` → Sam stops; next customer message saved only; staff reply delivers to Messenger.
4. Lead list shows **hot** and manual temperature flag.
5. Sales user on **unassigned** lead → **403** on both endpoints.
6. `chat-ended` lead → **400** on `ai-takeover`.