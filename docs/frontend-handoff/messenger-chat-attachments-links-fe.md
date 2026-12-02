# Messenger chat — attachments, links, and project ID display (FE handoff)

**Date:** 2 Dec 2026  
**Panels:** Admin, Sales (Open Chat / lead detail)  
**Backend branches:** `shubham-changes-13-aug`, `production-nov` (commits from `39b0f5a` onward)  
**Related:** [facebook-messenger-admin-chat-fe.md](./facebook-messenger-admin-chat-fe.md), [project-id-year-format-fe.md](./project-id-year-format-fe.md), [messenger-lead-name-ai-takeover-fe.md](./messenger-lead-name-ai-takeover-fe.md)

---

## Summary — what FE must ship

| # | Area | Action |
|---|------|--------|
| 1 | **Attachments** | Render `message.attachments[]` (images, files, video) in chat bubbles |
| 2 | **Placeholder** | Hide `[Sent an attachment]` when `attachments.length > 0` |
| 3 | **Links** | Use `message.links[]` and/or linkify `content` — open in new tab |
| 4 | **Live socket** | `new_message` payloads now include `attachments` + `links` (same as REST) |
| 5 | **Project ID** | Display `jobId` / `projectId` as **date + sequence** (`20261202001` → optional `2026/12/02-001`) |
| 6 | **Legacy IDs** | Old `20261165`-style IDs stay as-is (not “November” — yearly counter) |

---

## 1. Message fields (REST + Socket)

All of these return the same enriched shape via `withMessageSource` + `enrichMessageForClient`:

| Field | Type | Always present? | Notes |
|-------|------|-----------------|-------|
| `content` | string | yes | Plain text; may still contain raw URLs |
| `attachments` | array | yes (may be `[]`) | Messenger inbound media |
| `links` | string[] | yes (may be `[]`) | Server-parsed `http(s)` URLs from `content` |
| `origin`, `source`, `sourceLabel` | — | yes | Unchanged |

### Attachment object

```ts
type ChatAttachment = {
  type: 'image' | 'video' | 'audio' | 'file'
  url: string          // S3 public URL when AWS configured; else Facebook CDN (short-lived)
  title?: string
  mimeType?: string
}
```

### Example — customer image (Facebook)

```json
{
  "_id": "675abc…",
  "senderType": "customer",
  "senderName": "Tim",
  "content": "[Sent an attachment]",
  "attachments": [
    {
      "type": "image",
      "url": "https://your-bucket.s3.us-east-1.amazonaws.com/messenger/1733….jpg",
      "title": "",
      "mimeType": "image/jpeg"
    }
  ],
  "links": [],
  "createdAt": "2026-12-02T09:11:00.000Z",
  "origin": "messenger",
  "source": "facebook",
  "sourceLabel": "Facebook"
}
```

### Example — text + URL

```json
{
  "content": "Here is our site https://steelbuildingdepot.com/buildings",
  "attachments": [],
  "links": ["https://steelbuildingdepot.com/buildings"]
}
```

---

## 2. Where the API exposes messages

| Source | Path / event | Notes |
|--------|----------------|-------|
| Lead detail | `GET /api/admin/leads/:leadId/detail` | `data.recentMessages[]` (last 20) |
| Lead detail | `GET /api/sales/leads/:leadId/detail` | Same (assigned lead) |
| Full history | `GET /api/public/chat/history/:leadId` | All chat rows |
| Transcripts | `GET /api/admin|sales/leads/:leadId/transcripts?channel=…` | `data.chat.messages` / `data.messenger.messages` |
| Live | Socket `new_message` on `/admin` | Join `join_lead_chat` first |

**Backward compatibility:** Older rows have no `attachments` in DB — treat missing as `[]`. Old Messenger rows may be only `[Sent an attachment]` with **empty** attachments (cannot backfill).

---

## 3. UI implementation — attachments

### Rendering rules

```
if (attachments?.length > 0) {
  // Do NOT show bare "[Sent an attachment]" as the only body
  for each attachment:
    image  → <img src={url} alt="" loading="lazy" /> + lightbox optional
    video  → <video controls src={url} />
    audio  → <audio controls src={url} />
    file   → <a href={url} target="_blank" rel="noopener noreferrer">Open file</a>
}
// Still show content if it's real text (not the placeholder)
```

### Layout suggestion

- Place **attachments above or below** the text body inside the bubble.
- Max width ~280px for images; `object-fit: contain`; broken image → “Open in new tab” link using same `url`.
- **Staff messages** from CRM are still text-only today (no outbound attachment API).

### Error / broken URL

- If `img` `onError`, show: `Could not load preview — [Open attachment](url)`.

---

## 4. UI implementation — clickable links

**Option A (recommended):** Render `content` through a linkify helper **and** use `links` as source of truth for `href` (dedupe).

**Option B:** Split `content` on URLs from `links[]` and wrap matches in `<a>`.

```tsx
// Pseudocode
function renderMessageBody(msg: Message) {
  let text = msg.content || ''
  if (msg.attachments?.length && text === '[Sent an attachment]') {
    text = ''
  }
  return (
    <>
      {renderAttachments(msg.attachments)}
      {text ? <LinkifiedText text={text} links={msg.links} /> : null}
    </>
  )
}
```

**Anchor attributes (required):**

- `target="_blank"`
- `rel="noopener noreferrer"`
- Optional: `className` for link color inside bubbles

**Website chat:** `links` is also populated for website messages — reuse the same component for Admin/Sales Open Chat (not Messenger-only).

---

## 5. Socket handler update

When handling `new_message`, merge into local state **including** new fields:

```ts
socket.on('new_message', (msg) => {
  appendMessage({
    ...msg,
    attachments: msg.attachments ?? [],
    links: msg.links ?? [],
  })
})
```

If the client only spreads `_id`, `content`, `senderType`, attachments will never appear until a full detail refresh.

---

## 6. Project ID display (no FE change)

Backend formats **`jobId` / `projectId` in API responses** as `2026/12/02-001` (new leads). Legacy ids stay unchanged (e.g. `20261165`). Keep binding UI to `jobId` as today — no panel-wide formatter required. Optional **`jobIdCanonical`** is the compact DB id for integrations.

See [project-id-year-format-fe.md](./project-id-year-format-fe.md).

---

## 7. QA checklist

1. Send a **photo** from Facebook Messenger → admin Open Chat shows **image** (not only `[Sent an attachment]`).
2. Customer sends **text + https link** → link is **clickable** in bubble.
3. Refresh lead detail → `recentMessages` still shows attachments (REST).
4. Staff `sales_message` → still works; customer sees text on Facebook (no attachment upload from panel yet).
5. New lead created today → `jobId` starts with **today’s date** in US Eastern (`20261202…`), not `202611…` counter style.
6. Legacy lead `20261163` → still displays without breaking formatter.

---

## 8. Out of scope (backend v1)

- Staff sending images **to** Messenger from Open Chat
- Customer typing indicators from Facebook
- Backfilling old `[Sent an attachment]` rows without stored URLs

---

## 9. Deploy coordination

1. Deploy backend (`production-nov` on Render/VPS).
2. Ship FE attachment + linkify + project ID formatter.
3. Confirm production has **AWS S3** env vars so attachment `url` values are stable for `<img src>` (Facebook-only URLs may fail in browser after expiry).

For full Messenger socket/REST behavior, continue using [facebook-messenger-admin-chat-fe.md](./facebook-messenger-admin-chat-fe.md).