/**
 * Support-ticket backend unit tests (Batch 1, item 6).
 * The complaints table is the ticket system: creation validation,
 * ownership on replies, status transitions and pagination clamping.
 */
import * as complaintController from '../src/controllers/complaintController';
import { ComplaintRepository } from '../src/repositories/complaintRepository';

jest.mock('../src/repositories/complaintRepository');
jest.mock('../src/config/db', () => {
  const pool = {
    query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
  };
  return { __esModule: true, default: pool, getDb: jest.fn(() => pool), __pool: pool };
});
jest.mock('../src/utils/internalApi', () => ({
  getUsersBatch: jest.fn(async () => []),
  getCatalogBatch: jest.fn(async () => []),
  sendAdminNotification: jest.fn(async () => ({})),
  sendNotification: jest.fn(async () => ({})),
}));

const MockRepo = ComplaintRepository as jest.Mocked<typeof ComplaintRepository>;

function makeRes() {
  const res: any = {};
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

const CUSTOMER = { _id: 'user-1', role: 'customer' } as any;
const ADMIN = { _id: 'admin-1', role: 'admin', admin_role: 'support_admin' } as any;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('submitComplaint (ticket creation)', () => {
  it('rejects descriptions shorter than 5 chars', async () => {
    const req: any = { user: CUSTOMER, body: { description: 'bad' } };
    const res = makeRes();
    await complaintController.submitComplaint(req, res);
    expect(res._code).toBe(400);
    expect(MockRepo.create).not.toHaveBeenCalled();
  });

  it('rejects descriptions longer than 4000 chars', async () => {
    const req: any = { user: CUSTOMER, body: { description: 'x'.repeat(4001) } };
    const res = makeRes();
    await complaintController.submitComplaint(req, res);
    expect(res._code).toBe(400);
    expect(MockRepo.create).not.toHaveBeenCalled();
  });

  it('defaults unknown categories to General Enquiry and does not require a booking', async () => {
    MockRepo.create.mockResolvedValue({ id: 'c1', ticket_number: 'TKT-ABC123', user_id: 'user-1' } as any);
    const req: any = {
      user: CUSTOMER,
      body: { description: 'Payment deducted twice for my salon booking', category: 'Made Up Category', subject: 'Double charge' },
    };
    const res = makeRes();
    await complaintController.submitComplaint(req, res);
    expect(res._code).toBe(201);
    expect(MockRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'General Enquiry', bookingId: null })
    );
  });

  it('rejects a booking reference that does not resolve', async () => {
    const { getDb } = require('../src/config/db');
    getDb().query.mockResolvedValueOnce({ rows: [] }); // booking lookup misses
    const req: any = {
      user: CUSTOMER,
      body: { description: 'Provider did not show up on time', booking_id: '00000000-0000-0000-0000-000000000000' },
    };
    const res = makeRes();
    await complaintController.submitComplaint(req, res);
    expect(res._code).toBe(400);
    expect(MockRepo.create).not.toHaveBeenCalled();
  });

  it('403s when the referenced booking belongs to someone else', async () => {
    const { getDb } = require('../src/config/db');
    getDb().query.mockResolvedValueOnce({ rows: [{ id: 'bk-1', user_id: 'someone-else', provider_id: 'prov-7' }] });
    const req: any = {
      user: CUSTOMER,
      body: { description: 'Provider did not show up on time', booking_id: 'bk-1' },
    };
    const res = makeRes();
    await complaintController.submitComplaint(req, res);
    expect(res._code).toBe(403);
    expect(MockRepo.findRecentDuplicate).not.toHaveBeenCalled();
    expect(MockRepo.create).not.toHaveBeenCalled();
  });

  it('lets the professional assigned to the booking raise a ticket against it', async () => {
    const { getDb } = require('../src/config/db');
    getDb().query.mockResolvedValueOnce({ rows: [{ id: 'bk-1', user_id: 'someone-else', provider_id: 'prov-7' }] });
    MockRepo.create.mockResolvedValue({ id: 'c2', ticket_number: 'TKT-DEF456', user_id: 'prov-7' } as any);
    const req: any = {
      user: { _id: 'prov-7', role: 'provider' },
      body: { description: 'Customer was not at the address', booking_id: 'bk-1', category: 'Customer Issue' },
    };
    const res = makeRes();
    await complaintController.submitComplaint(req, res);
    expect(res._code).toBe(201);
    expect(MockRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: 'bk-1', userId: 'prov-7', category: 'Customer Issue' })
    );
  });

  it('returns the existing ticket instead of creating a second one on a repeat submit', async () => {
    const { sendAdminNotification } = require('../src/utils/internalApi');
    MockRepo.findRecentDuplicate.mockResolvedValueOnce({ id: 'c1', ticket_number: 'TKT-ABC123', user_id: 'user-1' } as any);
    const req: any = { user: CUSTOMER, body: { description: 'Payment deducted twice for my salon booking' } };
    const res = makeRes();
    await complaintController.submitComplaint(req, res);
    expect(MockRepo.findRecentDuplicate).toHaveBeenCalledWith(
      'user-1', 'Payment deducted twice for my salon booking', null, 120
    );
    expect(res._code).toBe(200);
    expect(res._body.id).toBe('c1');
    expect(MockRepo.create).not.toHaveBeenCalled();
    expect(sendAdminNotification).not.toHaveBeenCalled();
  });

  it('401s when there is no authenticated user', async () => {
    const req: any = { body: { description: 'Something went wrong with my order' } };
    const res = makeRes();
    await complaintController.submitComplaint(req, res);
    expect(res._code).toBe(401);
    expect(MockRepo.create).not.toHaveBeenCalled();
  });
});

describe('getMyComplaints (own list, pagination)', () => {
  it('clamps limit to 100 and forwards page', async () => {
    MockRepo.findByUserIdPaged.mockResolvedValue({ rows: [], total: 0 });
    const req: any = { user: CUSTOMER, query: { page: '3', limit: '5000' } };
    const res = makeRes();
    await complaintController.getMyComplaints(req, res);
    expect(MockRepo.findByUserIdPaged).toHaveBeenCalledWith('user-1', 3, 100, undefined);
    expect(res._code).toBeUndefined(); // res.json without status = 200
  });

  it('only accepts whitelisted status filters', async () => {
    MockRepo.findByUserIdPaged.mockResolvedValue({ rows: [], total: 0 });
    const req: any = { user: CUSTOMER, query: { status: 'bogus' } };
    const res = makeRes();
    await complaintController.getMyComplaints(req, res);
    expect(MockRepo.findByUserIdPaged).toHaveBeenCalledWith('user-1', 1, 20, undefined);
  });
});

describe('getComplaintById (thread visibility)', () => {
  it('403s when the caller neither owns the ticket nor is admin', async () => {
    MockRepo.findById.mockResolvedValue({ id: 'c1', user_id: 'someone-else' } as any);
    const req: any = { user: CUSTOMER, params: { id: 'c1' } };
    const res = makeRes();
    await complaintController.getComplaintById(req, res);
    expect(res._code).toBe(403);
  });

  it('returns messages to the owner', async () => {
    MockRepo.findById.mockResolvedValue({ id: 'c1', user_id: 'user-1' } as any);
    MockRepo.listMessages.mockResolvedValue([{ id: 'm1', body: 'hi' }] as any);
    const req: any = { user: CUSTOMER, params: { id: 'c1' } };
    const res = makeRes();
    await complaintController.getComplaintById(req, res);
    expect(res._body.data.messages).toHaveLength(1);
  });
});

describe('addComplaintMessage (replies)', () => {
  it('rejects empty bodies', async () => {
    const req: any = { user: CUSTOMER, params: { id: 'c1' }, body: { body: '  ' } };
    const res = makeRes();
    await complaintController.addComplaintMessage(req, res);
    expect(res._code).toBe(400);
  });

  it('customers cannot reply to a closed ticket; admins can', async () => {
    MockRepo.findById.mockResolvedValue({ id: 'c1', user_id: 'user-1', status: 'closed' } as any);
    const custReq: any = { user: CUSTOMER, params: { id: 'c1' }, body: { body: 'one more thing' } };
    const custRes = makeRes();
    await complaintController.addComplaintMessage(custReq, custRes);
    expect(custRes._code).toBe(400);

    MockRepo.addMessage.mockResolvedValue({ id: 'm1' });
    const adminReq: any = { user: ADMIN, params: { id: 'c1' }, body: { body: 'final note' } };
    const adminRes = makeRes();
    await complaintController.addComplaintMessage(adminReq, adminRes);
    expect(adminRes._code).toBe(201);
    expect(MockRepo.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ senderType: 'admin' })
    );
  });

  it('admin reply on an open ticket moves it to in_progress', async () => {
    MockRepo.findById.mockResolvedValue({ id: 'c1', user_id: 'user-1', status: 'open' } as any);
    MockRepo.addMessage.mockResolvedValue({ id: 'm1' });
    MockRepo.updateStatus.mockResolvedValue({ id: 'c1', status: 'in_progress' } as any);
    const req: any = { user: ADMIN, params: { id: 'c1' }, body: { body: 'we are on it' } };
    const res = makeRes();
    await complaintController.addComplaintMessage(req, res);
    expect(MockRepo.updateStatus).toHaveBeenCalledWith('c1', 'in_progress');
  });

  it('customer reply on a resolved ticket re-opens it', async () => {
    MockRepo.findById.mockResolvedValue({ id: 'c1', user_id: 'user-1', status: 'resolved' } as any);
    MockRepo.addMessage.mockResolvedValue({ id: 'm2' });
    MockRepo.updateStatus.mockResolvedValue({ id: 'c1', status: 'open' } as any);
    const req: any = { user: CUSTOMER, params: { id: 'c1' }, body: { body: 'issue is back' } };
    const res = makeRes();
    await complaintController.addComplaintMessage(req, res);
    expect(MockRepo.updateStatus).toHaveBeenCalledWith('c1', 'open');
  });
});

describe('updateComplaintStatus', () => {
  it('rejects statuses outside the schema CHECK', async () => {
    const req: any = { params: { id: 'c1' }, body: { status: 'wont_fix' } };
    const res = makeRes();
    await complaintController.updateComplaintStatus(req, res);
    expect(res._code).toBe(400);
    expect(MockRepo.updateStatus).not.toHaveBeenCalled();
  });
});
