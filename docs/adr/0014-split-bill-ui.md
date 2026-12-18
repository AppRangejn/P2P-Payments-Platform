# 0014. Split Bill UI: client-side key lifecycle and a shared transfer-progress hook

- Status: accepted
- Date: 2026-12-17
- Spec: §4.2 (group bills, idempotent forms, live updates), ADR 0012, 0013

## Context
Split Bill is backend-only after the Split Bill backend (ADR 0013). The UI must create bills, show a bill, let a participant pay their share
and surface `split.*` feed events, without weakening idempotency (invariant 5) or the visibility rule of ADR 0013.

## Decision
- **Pages** under `(app)/split`: list (Server Component first paint, cursor paging on the client), `new`, `[id]`.
  The `[id]` route accepts only a UUID before it goes into a BFF path.
- **Idempotency in the browser.** Bill creation and share payment are Client Components using the existing
  `IdempotentAttempt`: the key is created at the first submit, survives an unknown outcome (network, 502/503/504),
  and changes only when the body changes or after a definite outcome. The pay fingerprint is `shareId + walletId`.
- **Server decides visibility.** The detail component renders exactly the shares the BFF returns; the pay button
  appears only for the participant's own unpaid share (the initiator is never a participant).
- **Settlement is observed, not computed.** The UI never derives a bill status: after the transfer reaches a
  terminal state it refetches the bill (status is set in the saga's COMPLETED transaction, ADR 0013) and it
  refetches after a WebSocket reconnect.
- **Shared hook.** The push + polling fallback of the transfer form moved to `useTransferProgress` and is reused
  for share payments (no copy of the polling logic).
- **Money.** Amounts stay strings; the custom-share sum preview uses BigInt minor units.

## Consequences
- A second tab paying the same share is safe: the server allows one non-failed transfer per share.
- A share with a live transfer opened later shows progress from that transfer id.
- No cancel/expire, no cross-currency shares in the UI (not in the backend either).
