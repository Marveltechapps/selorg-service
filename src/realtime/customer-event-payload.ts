export interface RealtimeEventInput {
  orderId?: unknown;
  orderNumber?: unknown;
  hubKey?: unknown;
  offerHubKey?: unknown;
  rackCode?: unknown;
  dispatchBay?: unknown;
  bagCode?: unknown;
  status?: unknown;
  riderStage?: unknown;
  messageId?: unknown;
  senderType?: unknown;
  senderId?: unknown;
  senderName?: unknown;
  body?: unknown;
  createdAt?: unknown;
  orderIds?: unknown;
  [key: string]: unknown;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * Whitelist for customer Socket.IO bodies.
 * Lifecycle events stay limited to order fields.
 * `chat:message` also carries the fields the web chat panel reads.
 */
export function shapeRealtimePayload(
  event: string,
  payload: RealtimeEventInput,
  at = new Date().toISOString(),
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    event,
    orderId: text(payload.orderId),
    orderNumber: text(payload.orderNumber),
    hubKey: text(payload.hubKey) || text(payload.offerHubKey),
    rackCode: text(payload.rackCode) || text(payload.dispatchBay),
    dispatchBay: text(payload.dispatchBay) || text(payload.rackCode),
    bagCode: text(payload.bagCode),
    status: text(payload.status),
    riderStage: text(payload.riderStage),
    at,
  };

  if (event === 'chat:message') {
    const created = payload.createdAt;
    body.messageId = text(payload.messageId);
    body.senderType = text(payload.senderType);
    body.senderId = text(payload.senderId);
    body.senderName = text(payload.senderName);
    body.body = typeof payload.body === 'string' ? payload.body : null;
    body.createdAt = created instanceof Date
      ? created.toISOString()
      : text(created);
    body.orderIds = Array.isArray(payload.orderIds)
      ? payload.orderIds.map((id) => String(id)).filter(Boolean)
      : [];
  }

  return body;
}
