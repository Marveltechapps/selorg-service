/**
 * RID-01: legacy `/api/v1/rider/support-chat/*` must use workforce auth and
 * pickerId identity — never customer JWT / customer._id as riderId.
 */
import fs from 'fs';
import path from 'path';
import type { Request, Response, NextFunction } from 'express';

const getOrCreate = jest.fn();
const listMessages = jest.fn();
const sendMessage = jest.fn();
const markRead = jest.fn();
const toConversationDto = jest.fn((c) => c);

jest.mock('./support-chat.service', () => ({
  getOrCreateConversationForRider: getOrCreate,
  listMessages,
  sendMessage,
  markRead,
  toConversationDto,
}));

import * as controller from './support-chat.controller';

const RIDER_ID = '507f1f77bcf86cd799439011';
const CUSTOMER_ID = '507f1f77bcf86cd799439099';

function mockRes() {
  const res = {
    statusCode: 200,
    body: null as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
}

describe('RID-01 legacy rider support-chat auth', () => {
  const routesSrc = fs.readFileSync(path.join(__dirname, 'support-chat.routes.ts'), 'utf8');
  const controllerSrc = fs.readFileSync(path.join(__dirname, 'support-chat.controller.ts'), 'utf8');

  it('routes use authenticatePicker + requireRider, not authenticateCustomer', () => {
    expect(routesSrc).toContain('authenticatePicker');
    expect(routesSrc).toContain('requireRider');
    expect(routesSrc).not.toMatch(/authenticateCustomer/);
    expect(routesSrc).toContain("'/conversation'");
    expect(routesSrc).toContain("'/conversation/messages'");
    expect(routesSrc).toContain("'/conversation/read'");
  });

  it('controller resolves identity from pickerId only', () => {
    expect(controllerSrc).toContain('req.pickerId');
    expect(controllerSrc).not.toMatch(/req\.customer\?\.?_id/);
  });

  beforeEach(() => {
    getOrCreate.mockReset();
    listMessages.mockReset();
    sendMessage.mockReset();
    markRead.mockReset();
    getOrCreate.mockResolvedValue({ conversationId: 'sc-1', riderId: RIDER_ID, riderName: 'Rider' });
    listMessages.mockResolvedValue([]);
    sendMessage.mockResolvedValue({ id: 'm1' });
    markRead.mockResolvedValue({ conversationId: 'sc-1' });
  });

  it('rejects requests without pickerId (unauthenticated / customer principal)', async () => {
    const req = {
      customer: { _id: CUSTOMER_ID, profile: { name: 'Customer' } },
      user: { userId: 'admin-1', name: 'Admin' },
      body: {},
      query: {},
    } as unknown as Request;
    const res = mockRes();
    const next = jest.fn() as NextFunction;

    await controller.riderGetConversation(req, res, next);
    expect(next).toHaveBeenCalled();
    const err = (next as jest.Mock).mock.calls[0][0] as { statusCode?: number };
    expect(err?.statusCode ?? 401).toBe(401);
    expect(getOrCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['riderGetConversation', controller.riderGetConversation],
    ['riderGetMessages', controller.riderGetMessages],
    ['riderSendMessage', controller.riderSendMessage],
    ['riderMarkRead', controller.riderMarkRead],
  ] as const)('%s uses pickerId and never customer id', async (_name, handler) => {
    const req = {
      pickerId: RIDER_ID,
      customer: { _id: CUSTOMER_ID },
      body: { body: 'hello' },
      query: { limit: '20' },
    } as unknown as Request;
    const res = mockRes();
    const next = jest.fn() as NextFunction;

    await handler(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(getOrCreate).toHaveBeenCalledWith(RIDER_ID);
    expect(getOrCreate).not.toHaveBeenCalledWith(CUSTOMER_ID);
  });
});
