/**
 * Booking chat access rules (mobile Sprint 2).
 * A conversation belongs to the booking's customer and its assigned
 * professional. Anyone else is refused on list, read and send; the other
 * party's phone number never leaves the service for a non-admin caller.
 */
import * as chatController from '../src/controllers/chatController';
import { ChatRepository } from '../src/repositories/chatRepository';
import { BookingRepository } from '../src/repositories/bookingRepository';

jest.mock('../src/repositories/chatRepository');
jest.mock('../src/repositories/bookingRepository');
jest.mock('../src/config/db', () => {
  const pool = { query: jest.fn(async () => ({ rows: [], rowCount: 0 })) };
  return { __esModule: true, default: pool, getDb: jest.fn(() => pool) };
});
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn(async () => ({ data: {} })) } }));

const MockChat = ChatRepository as jest.Mocked<typeof ChatRepository>;
const MockBooking = BookingRepository as jest.Mocked<typeof BookingRepository>;

function makeRes() {
  const res: any = {};
  res.getHeader = jest.fn(() => undefined);
  res.status = jest.fn((code: number) => {
    res._code = code;
    return res;
  });
  res.json = jest.fn((body: any) => {
    res._body = body;
    return res;
  });
  return res;
}

const CUSTOMER = { _id: 'cust-1', role: 'customer', name: 'Asha' };
const STRANGER = { _id: 'cust-9', role: 'customer', name: 'Someone' };
const ADMIN = { _id: 'admin-1', role: 'admin', admin_role: 'support_admin' };
const UNSCOPED_ADMIN = { _id: 'admin-2', role: 'admin' };

const CONV: any = {
  id: 'conv-1',
  status: 'active',
  booking_id: 'BC-1001',
  customer: { id: 'cust-1', name: 'Asha', phone: '9000000001' },
  provider: { id: 'prov-1', name: 'Ravi', phone: '9000000002' },
};
const MESSAGE: any = { id: 'm1', text: 'hello', created_at: new Date('2026-01-01T10:00:00Z') };

const next = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
});

describe('getConversations', () => {
  it('401s without an authenticated user, even when a user_id is passed in the query', async () => {
    const res = makeRes();
    await chatController.getConversations({ query: { user_id: 'cust-1' } } as any, res, next);
    expect(res._code).toBe(401);
    expect(MockChat.findUserConversations).not.toHaveBeenCalled();
  });

  it('403s when the caller is not on the booking the conversation belongs to', async () => {
    MockChat.findConversationByIdOrBooking.mockResolvedValue(CONV);
    MockChat.isParticipant.mockResolvedValue(false);
    const res = makeRes();
    await chatController.getConversations({ user: STRANGER, query: { booking_id: 'BC-1001' } } as any, res, next);
    expect(MockChat.isParticipant).toHaveBeenCalledWith('conv-1', 'cust-9');
    expect(res._code).toBe(403);
  });

  it('strips both phone numbers for a participant', async () => {
    MockChat.findConversationByIdOrBooking.mockResolvedValue(CONV);
    MockChat.isParticipant.mockResolvedValue(true);
    const res = makeRes();
    await chatController.getConversations({ user: CUSTOMER, query: { booking_id: 'BC-1001' } } as any, res, next);
    expect(res._code).toBe(200);
    const [conv] = res._body.data;
    expect(conv.customer).toEqual({ id: 'cust-1', name: 'Asha' });
    expect(conv.provider).toEqual({ id: 'prov-1', name: 'Ravi' });
    expect(JSON.stringify(res._body)).not.toContain('9000000');
  });

  it('strips phone numbers from the caller\'s own list too', async () => {
    MockChat.findUserConversations.mockResolvedValue([CONV]);
    const res = makeRes();
    await chatController.getConversations({ user: CUSTOMER, query: {} } as any, res, next);
    expect(MockChat.findUserConversations).toHaveBeenCalledWith('cust-1', 'customer');
    expect(JSON.stringify(res._body)).not.toContain('9000000');
  });

  it('gives an assigned admin the full conversation without a participant check', async () => {
    MockChat.findConversationByIdOrBooking.mockResolvedValue(CONV);
    const res = makeRes();
    await chatController.getConversations({ user: ADMIN, query: { booking_id: 'BC-1001' } } as any, res, next);
    expect(MockChat.isParticipant).not.toHaveBeenCalled();
    expect(res._body.data[0].customer.phone).toBe('9000000001');
  });

  it('treats an admin role with no assigned sub-role as an ordinary caller', async () => {
    MockChat.findConversationByIdOrBooking.mockResolvedValue(CONV);
    MockChat.isParticipant.mockResolvedValue(false);
    const res = makeRes();
    await chatController.getConversations({ user: UNSCOPED_ADMIN, query: { booking_id: 'BC-1001' } } as any, res, next);
    expect(res._code).toBe(403);
  });

  it('returns an empty list when the booking has no conversation yet', async () => {
    MockChat.findConversationByIdOrBooking.mockResolvedValue(null);
    const res = makeRes();
    await chatController.getConversations({ user: CUSTOMER, query: { booking_id: 'BC-1001' } } as any, res, next);
    expect(res._code).toBe(200);
    expect(res._body.data).toEqual([]);
  });
});

describe('getConversationMessages', () => {
  it('401s without an authenticated user', async () => {
    const res = makeRes();
    await chatController.getConversationMessages({ params: { conversationId: 'conv-1' }, query: {} } as any, res, next);
    expect(res._code).toBe(401);
  });

  it('403s for a non-participant and never reads the messages', async () => {
    MockChat.findConversationByIdOrBooking.mockResolvedValue(CONV);
    MockChat.isParticipant.mockResolvedValue(false);
    const res = makeRes();
    await chatController.getConversationMessages(
      { user: STRANGER, params: { conversationId: 'conv-1' }, query: {} } as any, res, next
    );
    expect(res._code).toBe(403);
    expect(MockChat.getMessages).not.toHaveBeenCalled();
  });

  it('returns an empty page when nobody has written yet', async () => {
    MockChat.findConversationByIdOrBooking.mockResolvedValue(null);
    const res = makeRes();
    await chatController.getConversationMessages(
      { user: CUSTOMER, params: { conversationId: 'BC-1001' }, query: {} } as any, res, next
    );
    expect(res._code).toBe(200);
    expect(res._body.data).toEqual({ messages: [], total: 0, page: 1, limit: 50 });
    expect(MockChat.getMessages).not.toHaveBeenCalled();
  });

  it('clamps page and limit before querying', async () => {
    MockChat.findConversationByIdOrBooking.mockResolvedValue(CONV);
    MockChat.isParticipant.mockResolvedValue(true);
    MockChat.getMessages.mockResolvedValue({ messages: [MESSAGE], total: 1 });
    const res = makeRes();
    await chatController.getConversationMessages(
      { user: CUSTOMER, params: { conversationId: 'conv-1' }, query: { page: '-4', limit: '100000' } } as any, res, next
    );
    expect(MockChat.getMessages).toHaveBeenCalledWith('conv-1', 1, 100);
    expect(res._body.data.total).toBe(1);
  });
});

describe('sendMessage', () => {
  const send = (user: any, body: any, conversationId = 'conv-1') => {
    const res = makeRes();
    return chatController
      .sendMessage({ user, params: { conversationId }, body } as any, res, next)
      .then(() => res);
  };

  it('401s without an authenticated user, ignoring a senderId in the body', async () => {
    const res = await send(undefined, { text: 'hi', senderId: 'cust-1' });
    expect(res._code).toBe(401);
    expect(MockChat.addMessage).not.toHaveBeenCalled();
  });

  it('rejects an empty message', async () => {
    const res = await send(CUSTOMER, { text: '   ' });
    expect(res._code).toBe(400);
    expect(MockChat.addMessage).not.toHaveBeenCalled();
  });

  it('rejects a message over 4000 characters', async () => {
    const res = await send(CUSTOMER, { text: 'x'.repeat(4001) });
    expect(res._code).toBe(400);
    expect(MockChat.addMessage).not.toHaveBeenCalled();
  });

  it('403s for a non-participant on an existing conversation', async () => {
    MockChat.findConversationByIdOrBooking.mockResolvedValue(CONV);
    MockChat.isParticipant.mockResolvedValue(false);
    const res = await send(STRANGER, { text: 'let me in' });
    expect(res._code).toBe(403);
    expect(MockChat.addMessage).not.toHaveBeenCalled();
  });

  it('stores a participant\'s message under the authenticated id, trimmed', async () => {
    MockChat.findConversationByIdOrBooking.mockResolvedValue(CONV);
    MockChat.isParticipant.mockResolvedValue(true);
    MockChat.addMessage.mockResolvedValue(MESSAGE);
    const res = await send(CUSTOMER, { text: '  on my way down  ', senderId: 'prov-1' });
    expect(res._code).toBe(201);
    expect(MockChat.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', senderId: 'cust-1', text: 'on my way down' })
    );
  });

  it('opens the thread on the first message only for a booking the caller is on', async () => {
    MockChat.findConversationByIdOrBooking.mockResolvedValue(null);
    MockChat.findBookingForParty.mockResolvedValue({ id: 'bk-uuid', user_id: 'cust-1', provider_id: 'prov-1' });
    MockChat.findOrCreateConversation.mockResolvedValue(CONV);
    MockChat.addMessage.mockResolvedValue(MESSAGE);
    const res = await send(CUSTOMER, { text: 'hello' }, 'BC-1001');
    expect(MockChat.findBookingForParty).toHaveBeenCalledWith('BC-1001', 'cust-1');
    expect(MockChat.findOrCreateConversation).toHaveBeenCalledWith('bk-uuid', 'cust-1', 'prov-1');
    expect(res._code).toBe(201);
  });

  it('404s and creates nothing when the caller is not on the booking', async () => {
    MockChat.findConversationByIdOrBooking.mockResolvedValue(null);
    MockChat.findBookingForParty.mockResolvedValue(null);
    const res = await send(STRANGER, { text: 'hello' }, 'BC-1001');
    expect(res._code).toBe(404);
    expect(MockChat.findOrCreateConversation).not.toHaveBeenCalled();
    expect(MockChat.addMessage).not.toHaveBeenCalled();
    expect(MockBooking.findById).not.toHaveBeenCalled();
  });

  it('flags a conversation when a message carries a phone number', async () => {
    MockChat.findConversationByIdOrBooking.mockResolvedValue(CONV);
    MockChat.isParticipant.mockResolvedValue(true);
    MockChat.addMessage.mockResolvedValue(MESSAGE);
    await send(CUSTOMER, { text: 'call me on 98765 43210' });
    expect(MockChat.updateStatus).toHaveBeenCalledWith('conv-1', 'flagged');
  });
});
