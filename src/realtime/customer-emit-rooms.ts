export function customerRoom(userId: string): string {
  return `customer:${userId}`;
}

export function orderRoom(orderId: string): string {
  return `order:${orderId}`;
}

/** One Socket.IO emit to every room the customer may be in. Socket.IO de-duplicates. */
export function customerEmitRooms(userId: string, orderId?: string | null): string[] {
  const rooms = [customerRoom(userId)];
  const id = String(orderId || '').trim();
  if (id) rooms.push(orderRoom(id));
  return rooms;
}
