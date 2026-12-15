import { Request, Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { ProviderRepository } from '../../repositories/providerRepository';
import { ProviderServiceRepository } from '../../repositories/providerServiceRepository';
import { emitToUser } from '../../services/socketService';
import { getUsersBatch, searchUsersInternal, sendAdminNotification, checkActiveBookingByProvider, sendProviderNotification } from '../../utils/internalApi';
import { initializeProviderWalletOnce } from '../../services/walletLedgerService';
import axios from 'axios';

interface ResolvedUser {
  _id: string;
  name: string;
  email: string;
  phone: string;
}

// @desc    Get all providers
// @route   GET /api/providers
// @access  Private/Admin
export const getProviders = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const page  = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Number(req.query.limit) || 20);
    const offset = (page - 1) * limit;
    const status = req.query.status as string;
    const search = req.query.search as string;

    const conditions: string[] = ['deleted_at IS NULL'];
    const params: any[] = [];

    if (status === 'available') {
      conditions.push(`availability_status = 'available' AND is_busy = FALSE`);
    } else if (status === 'busy') {
      conditions.push(`is_busy = TRUE`);
    } else if (status === 'offline') {
      conditions.push(`availability_status = 'offline'`);
    } else if (status === 'pending') {
      // Every new partner is kyc_status='pending' from registration, so the
      // pending queue lists BOTH kinds of pending partner:
      //   * submitted     — onboarding_status <> 'DRAFT': the application was
      //     sent for review and can be approved.
      //   * not submitted — onboarding_status = 'DRAFT': the partner registered
      //     but never sent the application, so it CANNOT be approved.
      // The optional `submitted` query parameter narrows the queue to one of
      // the two. The numbers behind the tab badge and the dashboard tile come
      // from the server (getProviderStats / admin kyc-queue-stats), never from
      // the rows that happen to be on the current page.
      conditions.push(`kyc_status = 'pending'`);
      const submittedFilter = String(req.query.submitted || '').trim().toLowerCase();
      if (submittedFilter === 'submitted' || submittedFilter === 'true') {
        conditions.push(`onboarding_status <> 'DRAFT'`);
      } else if (submittedFilter === 'not_submitted' || submittedFilter === 'false') {
        conditions.push(`onboarding_status = 'DRAFT'`);
      }
    } else if (status && status !== 'all') {
      params.push(status);
      conditions.push(`kyc_status = $${params.length}`);
    }

    if (search && search.trim()) {
      // The search box promises "Name, ID, Phone". The provider row only holds
      // the partner code and the raw id -- the name and the phone belong to the
      // user in auth-service -- so a name/phone search used to match nothing
      // and the admin could only ever find a partner by identifier.
      // The name/phone half is resolved through auth-service's internal user
      // search and folded into this query as a set of user ids.
      const term = search.trim().replace(/^#/, '');
      const matchedUsers = await searchUsersInternal(term);
      const matchedUserIds = matchedUsers
        .map((u: any) => String(u.id || u._id || ''))
        .filter((id: string) => Boolean(id));

      params.push(`%${term}%`);
      const termParam = `$${params.length}`;
      const searchClauses = [
        `p.provider_code ILIKE ${termParam}`,
        `p.id::text ILIKE ${termParam}`
      ];
      if (matchedUserIds.length) {
        params.push(matchedUserIds);
        searchClauses.push(`p.user_id::text = ANY($${params.length})`);
      }
      conditions.push(`(${searchClauses.join(' OR ')})`);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const countRes = await db.query(
      `SELECT COUNT(*)::int as total FROM provider.providers p ${whereClause}`,
      params
    );
    const total = Number(countRes.rows[0]?.total || 0);

    const queryParams = [...params, limit, offset];
    const dataRes = await db.query(
      `SELECT p.*,
              b.account_holder_name, b.account_number_last4, b.ifsc_code, b.bank_name,
              b.branch, b.status as bank_status, b.verified_at AS bank_verified_at
       FROM provider.providers p
       LEFT JOIN provider.provider_bank_details b ON b.provider_id = p.id
       ${whereClause}
       ORDER BY p.created_at DESC
       LIMIT $${queryParams.length - 1} OFFSET $${queryParams.length}`,
      queryParams
    );

    const providers = dataRes.rows;
    const userIds = [...new Set(providers.map(p => String(p.user_id)).filter(Boolean))];
    const users = await getUsersBatch(userIds);
    const userMap = new Map<string, any>(users.map((u: any) => [String(u.id || u._id), u]));

    const enriched = providers.map(p => {
      const u = userMap.get(String(p.user_id));
      return {
        ...p,
        _id: p.id,
        // The bank details travel as a NESTED object, exactly like the
        // provider-side read (ProviderRepository.mapProviderRow) and exactly
        // like the single-provider endpoint (GET /providers/:id). The admin
        // console reads `provider.bank_details.*`; returning the bank columns
        // flat left the Bank Details section of the provider modal empty even
        // though the account was stored correctly.
        bank_details: p.account_holder_name ? {
          account_holder_name: p.account_holder_name,
          account_number_last4: p.account_number_last4,
          ifsc_code: p.ifsc_code,
          bank_name: p.bank_name,
          branch: p.branch,
          status: p.bank_status || 'pending',
          verified_at: p.bank_verified_at || null,
        } : undefined,
        user_id: u ?? p.user_id,
        name: u?.name || `Provider ${p.provider_code || p.id.slice(-6)}`,
        email: u?.email || 'N/A',
        phone: u?.phone || u?.mobile || 'N/A',
        walletBalance: Number(p.wallet_balance) || 0,
        reservedBalance: Number(p.reserved_balance) || 0,
        creditLimit: Number(p.credit_limit) || 0
      };
    });

    res.json({
      data: enriched,
      total,
      page,
      limit,
      pages: Math.ceil(total / limit)
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get batch of providers
// @route   POST /api/providers/batch
// @access  Public (Internal)
export const getProvidersBatch = async (req: Request, res: Response): Promise<void> => {
  try {
    const { ids } = req.body;
    if (!ids || !Array.isArray(ids)) {
      res.status(400).json({ message: 'Please provide an array of ids' });
      return;
    }
    const providers = await ProviderRepository.findByIds(ids);
    const userIds = [...new Set(providers.map(p => p.user_id).filter(Boolean))];
    const users = userIds.length ? await getUsersBatch(userIds) : [];
    const userMap = new Map(users.map((u: any) => [String(u.id || u._id), u]));

    const enriched = providers.map(p => {
      const u: any = userMap.get(p.user_id);
      return {
        ...p,
        user_id: u ?? p.user_id,
        name: u?.name || `Provider ${p.provider_code || p.id.slice(-6)}`,
        email: u?.email || 'N/A',
        phone: u?.phone || 'N/A'
      };
    });

    res.json(enriched);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get providers by user_ids (Internal API)
// @route   POST /api/providers/by-user-ids
// @access  Public (Internal)
export const getProvidersByUserIds = async (req: Request, res: Response): Promise<void> => {
  try {
    const { userIds } = req.body;
    if (!userIds || !Array.isArray(userIds)) {
      res.status(400).json({ message: 'Please provide an array of userIds' });
      return;
    }
    const providers = await ProviderRepository.findByIds(userIds);
    res.json(providers);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get provider count stats (Internal API)
// @route   GET /api/providers/stats
// @access  Public (Internal)
export const getProviderStats = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const resRow = await db.query(
      `SELECT 
         COUNT(*)::int as total,
         COUNT(*) FILTER (WHERE kyc_status = 'pending')::int as pending,
         COUNT(*) FILTER (WHERE kyc_status = 'pending' AND onboarding_status <> 'DRAFT')::int as pending_submitted,
         COUNT(*) FILTER (WHERE kyc_status = 'pending' AND onboarding_status = 'DRAFT')::int as pending_not_submitted,
         COUNT(*) FILTER (WHERE kyc_status = 'verified')::int as verified
       FROM provider.providers
       WHERE deleted_at IS NULL`
    );
    const row = resRow.rows[0] || {};
    res.json({
      total: Number(row.total) || 0,
      pending: Number(row.pending) || 0,
      pendingSubmitted: Number(row.pending_submitted) || 0,
      pendingNotSubmitted: Number(row.pending_not_submitted) || 0,
      verified: Number(row.verified) || 0
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Authoritative counts for the pending-KYC queue (admin panel).
 *
 * The tab badge and the dashboard "Approve KYC" tile read THESE numbers, not a
 * count of the rows that happen to be on the current page — a page-scoped
 * count is what made the badge disagree with the queue it labelled.
 */
export const getKycQueueStatsAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const resRow = await db.query(
      `SELECT 
         COUNT(*) FILTER (WHERE kyc_status = 'pending')::int as pending,
         COUNT(*) FILTER (WHERE kyc_status = 'pending' AND onboarding_status <> 'DRAFT')::int as pending_submitted,
         COUNT(*) FILTER (WHERE kyc_status = 'pending' AND onboarding_status = 'DRAFT')::int as pending_not_submitted,
         COUNT(*) FILTER (WHERE kyc_status = 'pending' AND onboarding_status = 'UNDER_REVIEW')::int as pending_actionable,
         COUNT(*) FILTER (WHERE kyc_status = 'verified')::int as verified,
         COUNT(*) FILTER (WHERE kyc_status = 'rejected')::int as rejected
       FROM provider.providers
       WHERE deleted_at IS NULL`
    );
    const row = resRow.rows[0] || {};
    res.json({
      pending: Number(row.pending) || 0,
      pendingSubmitted: Number(row.pending_submitted) || 0,
      pendingNotSubmitted: Number(row.pending_not_submitted) || 0,
      pendingActionable: Number(row.pending_actionable) || 0,
      verified: Number(row.verified) || 0,
      rejected: Number(row.rejected) || 0
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get single provider by ID
// @route   GET /api/providers/:id
// @access  Private/Admin
export const getProviderById = async (req: Request, res: Response): Promise<void> => {
  try {
    const provider = await ProviderRepository.findById(req.params.id as string);
    if (!provider) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    const users = await getUsersBatch([provider.user_id]);
    const user = users.length ? users[0] : null;

    res.json({
      ...provider,
      user_id: user ?? provider.user_id
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Create a provider profile
// @route   POST /api/providers
// @access  Private/Admin
export const createProvider = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, email, phone, password, profile_image, availability_status } = req.body;

    let user_id = req.body.user_id;

    if (!user_id && email && password) {
      try {
        const AUTH_URL = process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:5001';
        const registerRes = await axios.post(`${AUTH_URL}/api/users/register`, {
          name, email, phone, password, role: 'provider', profile_image
        });
        user_id = registerRes.data?.id || registerRes.data?._id;
      } catch (err: any) {
        res.status(400).json({ message: err.response?.data?.message || 'Failed to create user account' });
        return;
      }
    }

    if (!user_id) {
      res.status(400).json({ message: 'User ID or account credentials required' });
      return;
    }

    // Race-safe provisioning. A plain INSERT failed with
    // `duplicate key value violates unique constraint "ux_provider_user"` when
    // the profile already existed (including a soft-deleted one, which still
    // owns the unique index) or when two admins created it at the same time.
    const { provider: provisioned, created } = await ProviderRepository.provisionForUser(
      String(user_id),
      { availabilityStatus: availability_status }
    );

    if (!created) {
      res.status(400).json({
        message: provisioned.deleted_at
          ? 'Provider profile already exists for this user (the previous profile was deleted)'
          : 'Provider profile already exists for this user',
      });
      return;
    }

    const provider = provisioned;
    await initializeProviderWalletOnce(provider.id, 0);

    const users = await getUsersBatch([String(user_id)]);
    const user = users.length ? users[0] : null;

    sendAdminNotification(
      'New Provider Registration',
      `A new provider (${user?.name || email}) has registered and is pending verification.`,
      'system_alert',
      { provider_id: provider.id }
    ).catch(console.error);

    res.status(201).json({
      ...provider,
      _id: provider.id,
      user_id: user ?? provider.user_id,
      services: []
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update a provider profile
// @route   PUT /api/providers/:id
// @access  Private/Admin
export const updateProvider = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const provider = await ProviderRepository.findById(req.params.id as string);
    if (!provider) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    const { availability_status, is_verified, status, kyc_rejection_reason } = req.body;

    const updates: string[] = ['updated_at = NOW()'];
    const values: any[] = [provider.id];

    if (availability_status !== undefined) {
      values.push(availability_status);
      updates.push(`availability_status = $${values.length}`);
    }
    if (status !== undefined) {
      values.push(status);
      updates.push(`kyc_status = $${values.length}`);
      if (status === 'verified') {
        updates.push(`is_verified = TRUE`);
        updates.push(`onboarding_status = 'APPROVED'`);
        // Approving clears any previously stored rejection reason.
        updates.push(`kyc_rejection_reason = NULL`);
      } else if (status === 'rejected') {
        updates.push(`is_verified = FALSE`);
        updates.push(`onboarding_status = 'ACTION_REQUIRED'`);
        values.push(kyc_rejection_reason || null);
        updates.push(`kyc_rejection_reason = $${values.length}`);
      }
    } else if (is_verified !== undefined) {
      values.push(Boolean(is_verified));
      updates.push(`is_verified = $${values.length}`);
    }

    const updateRes = await db.query(
      `UPDATE provider.providers SET ${updates.join(', ')} WHERE id = public.try_uuid($1) RETURNING *`,
      values
    );

    const updated = updateRes.rows[0];

    if (status && status !== provider.kyc_status && provider.user_id) {
      const bUserId = provider.user_id;
      if (status === 'verified') {
        sendProviderNotification(
          bUserId,
          'Profile Verification Approved',
          'Congratulations! Your profile verification has been approved.',
          'system_alert',
          { kyc_status: 'verified' }
        ).catch(err => console.error('[NOTIFICATION] Failed to send verification notification:', err));
      } else if (status === 'rejected') {
        sendProviderNotification(
          bUserId,
          'Profile Verification Rejected',
          `Unfortunately, your profile verification was rejected. Reason: ${kyc_rejection_reason || 'Documents did not meet our verification standards.'}`,
          'system_alert',
          { kyc_status: 'rejected' }
        ).catch(err => console.error('[NOTIFICATION] Failed to send rejection notification:', err));
      }
    }

    const users = await getUsersBatch([provider.user_id]);
    const user = users.length ? users[0] : null;
    const services = await ProviderServiceRepository.getServicesForProvider(provider.id);

    res.json({
      ...updated,
      _id: updated.id,
      user_id: user ?? provider.user_id,
      services
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete a provider profile
// @route   DELETE /api/providers/:id
// @access  Private/Admin
export const deleteProvider = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const delRes = await db.query(
      `UPDATE provider.providers
       SET deleted_at = NOW(),
           status = 'blocked',
           availability_status = 'offline'
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1`,
      [req.params.id]
    );

    if (delRes.rowCount === 0) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    await db.query(
      `UPDATE provider.provider_services
       SET is_active = FALSE
       WHERE provider_id = public.try_uuid($1)`,
      [req.params.id]
    );

    res.json({ message: 'Provider profile and associated services removed successfully' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const socketEmitInternal = async (req: Request, res: Response): Promise<void> => {
  try {
    const { userId, event, data } = req.body;
    emitToUser(userId, event, data);
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const getActiveSubservices = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const resRow = await db.query(
      `SELECT DISTINCT pss.subservice_id::text
       FROM provider.provider_service_subservices pss
       INNER JOIN provider.provider_services ps ON ps.id = pss.provider_service_id
       WHERE ps.is_active = TRUE`
    );
    res.status(200).json({ subservice_ids: resRow.rows.map(r => r.subservice_id) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const releaseProviderAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { force } = req.body;
    const providerId = req.params.id as string;

    const provider = await ProviderRepository.findById(providerId);
    if (!provider) {
      res.status(404).json({ success: false, message: 'Provider not found' });
      return;
    }

    if (provider.is_busy && force !== true) {
      const hasActive = await checkActiveBookingByProvider(providerId);
      if (hasActive) {
        res.status(409).json({
          success: false,
          warning: true,
          message: 'Provider has an active booking. Are you sure you want to release them?'
        });
        return;
      }
    }

    await db.query(
      `UPDATE provider.providers
       SET availability_status = 'available',
           is_busy = FALSE,
           updated_at = NOW()
       WHERE id = $1`,
      [provider.id]
    );

    res.json({ success: true, message: 'Provider released successfully' });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const getDispatchHistory = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { bookingId } = req.params;

    const reqRes = await db.query(
      `SELECT jr.*, p.user_id
       FROM provider.job_requests jr
       LEFT JOIN provider.providers p ON p.id = jr.provider_id
       WHERE jr.booking_id::text = $1
       ORDER BY jr.created_at DESC`,
      [bookingId]
    );

    const jobRequests = reqRes.rows;
    const providerUserIds = jobRequests.map((jr: any) => String(jr.user_id)).filter(Boolean);
    const users = providerUserIds.length ? await getUsersBatch(providerUserIds) : [];
    const userMap = new Map<string, any>(users.map((u: any) => [String(u.id || u._id), u]));

    const history = jobRequests.map((jr: any) => {
      const user = jr.user_id ? userMap.get(String(jr.user_id)) : null;
      return {
        _id: jr.id,
        provider_id: jr.provider_id,
        provider_name: user?.name || 'Unknown Provider',
        provider_phone: user?.phone || 'N/A',
        status: jr.status,
        sent_at: jr.offered_at || jr.created_at,
        expired_at: jr.responded_at,
      };
    });

    res.json(history);
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const getKitPurchases = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const ordRes = await db.query(
      `SELECT po.*, p.user_id
       FROM provider.provider_orders po
       LEFT JOIN provider.providers p ON p.id = po.provider_id
       ORDER BY po.created_at DESC`
    );
    const orders = ordRes.rows;

    const userIds = [...new Set(orders.map(o => String(o.user_id)).filter(Boolean))];
    const users = await getUsersBatch(userIds);
    const userMap = new Map<string, ResolvedUser>(users.map((u: any) => [String(u.id || u._id), u]));

    const enrichedOrders = orders.map(order => {
      const user = order.user_id ? userMap.get(String(order.user_id)) : null;
      return {
        _id: order.id,
        providerName: user?.name || 'Unknown',
        providerPhone: user?.phone || '',
        paymentStatus: order.status,
        amount: Number(order.total_amount),
        grandTotal: Number(order.total_amount),
        createdAt: order.created_at,
      };
    });

    const paidOrders = orders.filter(o => o.status === 'paid');
    const stats = {
      totalKitsSold: paidOrders.length,
      pendingOrders: orders.filter(o => o.status === 'pending').length,
      totalRevenue: paidOrders.reduce((sum, o) => sum + (Number(o.total_amount) || 0), 0),
    };

    res.json({ stats, orders: enrichedOrders });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const getKitTracking = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const pRes = await db.query(
      `SELECT p.id, p.user_id, p.created_at, po.status as order_status, po.created_at as purchase_date
       FROM provider.providers p
       LEFT JOIN provider.provider_orders po ON po.provider_id = p.id
       WHERE p.deleted_at IS NULL`
    );
    const providers = pRes.rows;
    const userIds = [...new Set(providers.map(p => String(p.user_id)).filter(Boolean))];
    const users = await getUsersBatch(userIds);
    const userMap = new Map<string, ResolvedUser>(users.map((u: any) => [String(u.id || u._id), u]));

    const enrichedProviders = providers.map(p => {
      const user = p.user_id ? userMap.get(String(p.user_id)) : null;
      const status = p.order_status === 'paid' ? 'Purchased' : (p.order_status === 'pending' ? 'Pending Payment' : 'Not Purchased');
      return {
        _id: p.id,
        providerName: user?.name || 'Unknown',
        providerPhone: user?.phone || '',
        status,
        purchaseDate: p.purchase_date,
      };
    });

    const stats = {
      purchased: enrichedProviders.filter(p => p.status === 'Purchased').length,
      pendingPayment: enrichedProviders.filter(p => p.status === 'Pending Payment').length,
      notPurchased: enrichedProviders.filter(p => p.status === 'Not Purchased').length,
    };

    res.json({ stats, providers: enrichedProviders });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const getKitPickups = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const ordRes = await db.query(
      `SELECT po.*, p.user_id
       FROM provider.provider_orders po
       LEFT JOIN provider.providers p ON p.id = po.provider_id
       WHERE po.status = 'paid'
       ORDER BY po.updated_at DESC`
    );
    const orders = ordRes.rows;

    const userIds = [...new Set(orders.map(o => String(o.user_id)).filter(Boolean))];
    const users = await getUsersBatch(userIds);
    const userMap = new Map<string, ResolvedUser>(users.map((u: any) => [String(u.id || u._id), u]));

    const enrichedOrders = orders.map(order => {
      const user = order.user_id ? userMap.get(String(order.user_id)) : null;
      return {
        _id: order.id,
        providerId: order.provider_id,
        providerName: user?.name || 'Unknown',
        providerPhone: user?.phone || '',
        amount: Number(order.total_amount),
        createdAt: order.created_at,
      };
    });

    res.json(enrichedOrders);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const updateKitPickupStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { id } = req.params;
    const { fulfillmentStatus } = req.body;

    const ordRes = await db.query(
      `UPDATE provider.provider_orders
       SET status = COALESCE($2, status),
           updated_at = NOW()
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
       RETURNING *`,
      [id, fulfillmentStatus]
    );

    if (ordRes.rows.length === 0) {
      res.status(404).json({ message: 'Order not found' });
      return;
    }

    res.json({ success: true, order: ordRes.rows[0] });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * The admin screen "Provider Subscription Policies" edits one card per tier:
 * { policyKey, name, description, requiresWallet, deductsLeadFee, durationDays,
 *   gracePeriodDays, isActive }.
 *
 * The table stores the tier plus a `rules` jsonb bag. The translation between
 * the two happens exactly once, here, so the screen always receives the shape
 * it renders and the saved values always land back in the same bag.
 */
const SUBSCRIPTION_POLICY_DEFAULTS: Record<string, Record<string, any>> = {
  wallet_based: {
    name: 'Wallet-Based',
    description:
      'Default model. The partner pays the standard lead fee from the wallet for every job they accept, so the wallet must stay above the minimum balance.',
    requiresWallet: true,
    deductsLeadFee: true,
    durationDays: 30,
    gracePeriodDays: 7,
  },
  free_trial: {
    name: 'Free Trial',
    description:
      'Zero-fee trial window for a new or returning partner. The wallet balance is not checked and no lead fee is deducted while the trial runs.',
    requiresWallet: false,
    deductsLeadFee: false,
    durationDays: 30,
    gracePeriodDays: 7,
  },
  premium: {
    name: 'Premium',
    description:
      'Paid zero-fee access tier. The wallet balance is not checked and no lead fee is deducted while the subscription is active.',
    requiresWallet: false,
    deductsLeadFee: false,
    durationDays: 365,
    gracePeriodDays: 7,
  },
  sponsored: {
    name: 'Sponsored',
    description:
      'Zero-fee access tier granted by a campaign or a partner manager. The wallet balance is not checked and no lead fee is deducted while the sponsorship runs.',
    requiresWallet: false,
    deductsLeadFee: false,
    durationDays: 365,
    gracePeriodDays: 7,
  },
};

// The order the cards are rendered in — the billing-model cascade the
// platform actually implements (wallet fallback → trial → paid → sponsored).
const SUBSCRIPTION_POLICY_ORDER = ['wallet_based', 'free_trial', 'premium', 'sponsored'];

const toSubscriptionPolicy = (row: any) => {
  const rules = row?.rules && typeof row.rules === 'object' ? row.rules : {};
  const tier = String(row?.tier || '');
  const fallback = SUBSCRIPTION_POLICY_DEFAULTS[tier] || {};
  const num = (value: unknown, fallbackValue: number): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallbackValue;
  };

  return {
    _id: String(row?.id),
    tier,
    policyKey: tier,
    name: typeof rules.name === 'string' && rules.name.trim() ? rules.name : (fallback.name || tier),
    description: typeof rules.description === 'string' ? rules.description : (fallback.description || ''),
    requiresWallet:
      typeof rules.requiresWallet === 'boolean'
        ? rules.requiresWallet
        : fallback.requiresWallet !== false,
    deductsLeadFee:
      typeof rules.deductsLeadFee === 'boolean'
        ? rules.deductsLeadFee
        : fallback.deductsLeadFee !== false,
    durationDays: num(rules.durationDays, fallback.durationDays ?? 30),
    gracePeriodDays: num(rules.gracePeriodDays, fallback.gracePeriodDays ?? 7),
    isActive: typeof rules.isActive === 'boolean' ? rules.isActive : true,
    pricing: row?.pricing && typeof row.pricing === 'object' ? row.pricing : {},
    updated_at: row?.updated_at || null,
  };
};

const sortSubscriptionPolicies = (rows: any[]) => {
  const order = (tier: string): number => {
    const idx = SUBSCRIPTION_POLICY_ORDER.indexOf(tier);
    return idx === -1 ? SUBSCRIPTION_POLICY_ORDER.length : idx;
  };
  return [...rows].sort(
    (a, b) => order(String(a.tier)) - order(String(b.tier)) || String(a.tier).localeCompare(String(b.tier))
  );
};

/**
 * Seeds the default policy catalogue when the table is empty so the screen is
 * never blank. Idempotent: it only writes when there is nothing to show.
 */
const seedSubscriptionPoliciesIfEmpty = async (db: ReturnType<typeof getDb>): Promise<void> => {
  const existing = await db.query(`SELECT COUNT(*)::int as count FROM provider.subscription_policies`);
  if (Number(existing.rows[0]?.count || 0) > 0) return;

  const tiers = SUBSCRIPTION_POLICY_ORDER;
  const values: string[] = [];
  const params: any[] = [];
  tiers.forEach((tier, idx) => {
    const base = idx * 3 + 1;
    params.push(tier);
    values.push(`($${base}, $${base + 1}::jsonb, $${base + 2}::jsonb)`);
  });
  tiers.forEach((tier, idx) => {
    const base = idx * 3 + 1;
    const def = SUBSCRIPTION_POLICY_DEFAULTS[tier];
    params.push(
      JSON.stringify({
        name: def.name,
        description: def.description,
        requiresWallet: def.requiresWallet,
        deductsLeadFee: def.deductsLeadFee,
        durationDays: def.durationDays,
        gracePeriodDays: def.gracePeriodDays,
        isActive: true,
      })
    );
    params.push(JSON.stringify({ model: tier, currency: 'INR', leadFee: def.deductsLeadFee ? 100 : 0 }));
  });

  await db.query(
    `INSERT INTO provider.subscription_policies (tier, rules, pricing) VALUES ${values.join(', ')}
     ON CONFLICT (tier) DO NOTHING`,
    params
  );
};

export const getSubscriptionPolicies = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    await seedSubscriptionPoliciesIfEmpty(db);

    const polRes = await db.query(`SELECT * FROM provider.subscription_policies`);
    res.json(sortSubscriptionPolicies(polRes.rows).map(p => toSubscriptionPolicy(p)));
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const upsertSubscriptionPolicy = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const body = req.body || {};

    // The admin screen POSTs the whole policy card (flat, camelCase). Older
    // callers POST { tier, rules, pricing }. Both shapes are accepted.
    const tier = String(body.policyKey || body.tier || '').trim();
    if (!tier) {
      res.status(400).json({ message: 'policyKey (or tier) is required' });
      return;
    }

    const incomingRules = body.rules && typeof body.rules === 'object' ? body.rules : {};
    // Only the fields the caller actually sent become part of the patch, so a
    // partial save never wipes the rest of the policy.
    const rules: Record<string, any> = {
      ...incomingRules,
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.description !== undefined ? { description: String(body.description) } : {}),
      ...(typeof body.requiresWallet === 'boolean' ? { requiresWallet: body.requiresWallet } : {}),
      ...(typeof body.deductsLeadFee === 'boolean' ? { deductsLeadFee: body.deductsLeadFee } : {}),
      ...(body.durationDays !== undefined ? { durationDays: Number(body.durationDays) } : {}),
      ...(body.gracePeriodDays !== undefined ? { gracePeriodDays: Number(body.gracePeriodDays) } : {}),
      ...(typeof body.isActive === 'boolean' ? { isActive: body.isActive } : {}),
    };

    const pricing = body.pricing && typeof body.pricing === 'object' ? body.pricing : {};

    // One row per tier: the save UPDATES the existing policy instead of
    // appending a duplicate (the unique index on tier makes this atomic).
    const polRes = await db.query(
      `INSERT INTO provider.subscription_policies (tier, rules, pricing)
       VALUES ($1, $2::jsonb, $3::jsonb)
       ON CONFLICT (tier) DO UPDATE
       SET rules = provider.subscription_policies.rules || EXCLUDED.rules,
           pricing = provider.subscription_policies.pricing || EXCLUDED.pricing,
           updated_at = NOW()
       RETURNING *`,
      [tier, JSON.stringify(rules), JSON.stringify(pricing)]
    );

    res.json({ success: true, policy: toSubscriptionPolicy(polRes.rows[0]) });
  } catch (error: any) {
    // The unique index on tier is what makes the upsert atomic. If the
    // deployment is missing migration 091, say so instead of failing blind.
    if (String(error?.code) === '23505' || /unique or exclusion constraint/i.test(error?.message || '')) {
      res.status(409).json({
        message:
          'Subscription policies need the unique tier index. Apply migration 091_subscription_policy_upsert.sql and retry.',
      });
      return;
    }
    res.status(500).json({ message: error.message });
  }
};

export const updateProviderSubscriptionAdmin = async (req: any, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { id } = req.params;
    const { subscriptionType, accessMode, durationOption, customEndDate, reason } = req.body;

    const isFree = subscriptionType === 'free_trial' || subscriptionType === 'free_access';

    // Pre-load for 404 handling + immutable audit trail (old snapshot).
    const oldRes = await db.query(
      `SELECT id, subscription_type, access_mode, subscription_status, subscription_end_date
       FROM provider.providers
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) AND deleted_at IS NULL
       LIMIT 1`,
      [id]
    );
    if (oldRes.rows.length === 0) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }
    const oldRow = oldRes.rows[0];

    // Calculate end date for free trial
    let endDate: string | null = null;
    if (isFree) {
      if (customEndDate) {
        endDate = customEndDate;
      } else if (durationOption === '30_days') {
        endDate = new Date(Date.now() + 30 * 86400000).toISOString();
      } else if (durationOption === '90_days') {
        endDate = new Date(Date.now() + 90 * 86400000).toISOString();
      } else if (durationOption === '7_days') {
        endDate = new Date(Date.now() + 7 * 86400000).toISOString();
      } else {
        // Default 30 days
        endDate = new Date(Date.now() + 30 * 86400000).toISOString();
      }
    }

    const updRes = await db.query(
      `UPDATE provider.providers
       SET subscription_type = $2,
           access_mode = $3,
           subscription_status = CASE WHEN $4::boolean THEN 'active' ELSE subscription_status END,
           subscription_start_date = CASE WHEN $4::boolean THEN NOW() ELSE subscription_start_date END,
           subscription_end_date = CASE WHEN $5::timestamptz IS NOT NULL THEN $5::timestamptz ELSE subscription_end_date END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [oldRow.id, subscriptionType || 'standard', accessMode || 'standard', isFree, endDate]
    );

    const newRow = updRes.rows[0];

    // Best-effort audit trail: an admin subscription change must be reviewable
    // in the modal history. Never fail the mutation because the log write broke.
    try {
      const adminId = String(req.user?.id || req.user?._id || '') || null;
      await db.query(
        `INSERT INTO provider.subscription_audit_logs (
           provider_id, action, old_value, new_value, performed_by
         ) VALUES ($1, 'admin_subscription_update', $2, $3, $4)`,
        [
          oldRow.id,
          JSON.stringify({
            subscription_type: oldRow.subscription_type,
            access_mode: oldRow.access_mode,
            subscription_status: oldRow.subscription_status,
            subscription_end_date: oldRow.subscription_end_date
          }),
          JSON.stringify({
            subscription_type: newRow.subscription_type,
            access_mode: newRow.access_mode,
            subscription_status: newRow.subscription_status,
            subscription_end_date: newRow.subscription_end_date,
            reason: reason ? String(reason) : null
          }),
          adminId
        ]
      );
    } catch (auditErr: any) {
      console.error('[SUBSCRIPTION AUDIT] admin update log failed:', auditErr?.message);
    }

    res.json({ success: true, provider: newRow });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const getSubscriptionDashboardStatsAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    // Plan buckets must be MUTUALLY EXCLUSIVE, otherwise one partner holding
    // both a billing model (subscription_type) and an access tier (access_mode)
    // is counted twice: the dashboard's stacked mix then sums to more than
    // `total`, the percentages are meaningless, and partners on the 'standard'
    // default fell into no bucket at all (the card rendered all zeros).
    // Cascade: sponsored > premium > free_trial > standard/wallet catch-all.
    const statsRes = await db.query(
      `SELECT 
         COUNT(*)::int as total,
         COUNT(*) FILTER (WHERE COALESCE(access_mode, '') NOT IN ('premium', 'sponsored')
                            AND COALESCE(subscription_type, '') <> 'free_trial')::int as wallet_based,
         COUNT(*) FILTER (WHERE COALESCE(access_mode, '') NOT IN ('premium', 'sponsored')
                            AND subscription_type = 'free_trial')::int as free_trial,
         COUNT(*) FILTER (WHERE access_mode = 'premium')::int as premium,
         COUNT(*) FILTER (WHERE access_mode = 'sponsored')::int as sponsored,
         COUNT(*) FILTER (WHERE subscription_status IN ('active', 'expiring')
                            AND subscription_end_date IS NOT NULL
                            AND subscription_end_date > NOW()
                            AND subscription_end_date <= NOW() + INTERVAL '7 days')::int as expiring_this_week,
         COUNT(*) FILTER (WHERE subscription_status = 'grace_period')::int as grace_period,
         COUNT(*) FILTER (WHERE subscription_status = 'expired')::int as expired
       FROM provider.providers
       WHERE deleted_at IS NULL`
    );
    const row = statsRes.rows[0] || {};
    res.json({
      total: Number(row.total) || 0,
      walletBased: Number(row.wallet_based) || 0,
      freeTrial: Number(row.free_trial) || 0,
      premium: Number(row.premium) || 0,
      sponsored: Number(row.sponsored) || 0,
      expiringThisWeek: Number(row.expiring_this_week) || 0,
      gracePeriod: Number(row.grace_period) || 0,
      expired: Number(row.expired) || 0
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const getProviderAuditLogsAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { providerId } = req.params;
    const logsRes = await db.query(
      `SELECT sal.id, sal.provider_id, sal.action, sal.old_value, sal.new_value,
              sal.performed_by, sal.created_at,
              u.name AS performed_by_name, u.email AS performed_by_email
       FROM provider.subscription_audit_logs sal
       LEFT JOIN auth.users u ON u.id = sal.performed_by
       WHERE sal.provider_id = public.try_uuid($1) OR sal.legacy_mongo_id = $1
       ORDER BY sal.created_at DESC
       LIMIT 50`,
      [providerId]
    );
    res.json(logsRes.rows.map(r => ({
      ...r,
      performed_by: r.performed_by_name || r.performed_by_email || r.performed_by || 'system'
    })));
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const getWalletCenterStatsAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    // Every card on "Admin Wallet & Subscription Center" is derived from the
    // live provider rows:
    //   low balance      → wallet credit below the ₹100 lead-fee threshold
    //   free access      → trial / free-access billing OR a premium /
    //                       sponsored access tier (zero-fee partners)
    //   grace period     → subscription currently inside its 7-day soft landing
    //   blocked COD dues → dispatch restricted until the cash is remitted
    const statsRes = await db.query(
      `SELECT 
         COUNT(*) FILTER (WHERE wallet_balance < 100)::int as low_balance,
         COUNT(*) FILTER (
           WHERE COALESCE(subscription_type, '') IN ('free_trial', 'free_access')
              OR COALESCE(access_mode, '') IN ('premium', 'sponsored')
         )::int as free_access,
         COUNT(*) FILTER (
           WHERE subscription_status = 'grace_period'
              OR (grace_period_end IS NOT NULL AND grace_period_end > NOW())
         )::int as grace_period,
         COUNT(*) FILTER (WHERE is_dispatch_blocked_by_cod = TRUE)::int as blocked_cod
       FROM provider.providers
       WHERE deleted_at IS NULL`
    );
    const row = statsRes.rows[0] || {};
    res.json({
      lowBalanceCount: Number(row.low_balance) || 0,
      freeAccessCount: Number(row.free_access) || 0,
      gracePeriodCount: Number(row.grace_period) || 0,
      blockedCodCount: Number(row.blocked_cod) || 0
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const searchProvidersInternal = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { keyword, userIds } = req.body;
    const conditions: string[] = ['deleted_at IS NULL'];
    const params: any[] = [];

    if (Array.isArray(userIds) && userIds.length > 0) {
      params.push(userIds);
      conditions.push(`user_id::text = ANY($${params.length})`);
    }

    if (keyword && typeof keyword === 'string' && keyword.trim()) {
      params.push(`%${keyword.trim()}%`);
      conditions.push(`(provider_code ILIKE $${params.length} OR id::text ILIKE $${params.length})`);
    }

    const resData = await db.query(
      `SELECT id, user_id, provider_code, availability_status FROM provider.providers
       WHERE ${conditions.join(' AND ')}
       LIMIT 100`,
      params
    );

    res.json(resData.rows.map(r => ({ ...r, _id: r.id })));
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// ── Kit Collection Hub Admin Controllers ──────────────────────────────────────

export const getKitCollectionSettings = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const result = await db.query(
      `SELECT * FROM provider.kit_collection_settings ORDER BY created_at ASC LIMIT 1`
    );
    const settings = result.rows[0] || {
      location_name: 'BharatClap Bengaluru Central Hub',
      collection_address: 'BharatClap Regional Center, 4th Floor, 80 Feet Road, Koramangala 4th Block, Bengaluru, Karnataka 560034',
      contact_person: 'Kit Distribution & Ops Team',
      contact_number: '+91 98765 43210',
      collection_instructions: 'Please carry your original Aadhaar card / Government ID and present your Unique Collection ID at the reception counter. Kit verification and handover takes approximately 5-10 minutes.',
      operating_hours: 'Mon - Sat: 10:00 AM - 6:00 PM'
    };
    res.json(settings);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const saveKitCollectionSettings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const {
      location_name,
      collection_address,
      contact_person,
      contact_number,
      collection_instructions,
      operating_hours
    } = req.body;
    const adminId = req.user?.id || req.user?._id || null;

    const existing = await db.query(
      `SELECT id FROM provider.kit_collection_settings ORDER BY created_at ASC LIMIT 1`
    );

    let savedRow;
    if (existing.rows.length > 0) {
      const updateRes = await db.query(
        `UPDATE provider.kit_collection_settings
         SET location_name = COALESCE($1, location_name),
             collection_address = COALESCE($2, collection_address),
             contact_person = COALESCE($3, contact_person),
             contact_number = COALESCE($4, contact_number),
             collection_instructions = COALESCE($5, collection_instructions),
             operating_hours = COALESCE($6, operating_hours),
             updated_at = NOW(),
             updated_by = $7
         WHERE id = $8
         RETURNING *`,
        [
          location_name,
          collection_address,
          contact_person,
          contact_number,
          collection_instructions,
          operating_hours,
          adminId,
          existing.rows[0].id
        ]
      );
      savedRow = updateRes.rows[0];
    } else {
      const insertRes = await db.query(
        `INSERT INTO provider.kit_collection_settings (
           location_name, collection_address, contact_person, contact_number, collection_instructions, operating_hours, updated_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          location_name,
          collection_address,
          contact_person,
          contact_number,
          collection_instructions,
          operating_hours,
          adminId
        ]
      );
      savedRow = insertRes.rows[0];
    }

    res.json({
      success: true,
      message: 'Collection details saved successfully',
      settings: savedRow
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const getPendingKitCollections = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const search = req.query.search ? String(req.query.search).trim() : '';

    let query = `
      SELECT p.id, p.user_id, p.kit_collection_id, p.kit_collection_status, p.kit_payment_status, p.kit_payment_id, p.kit_payment_date, p.created_at, p.updated_at
      FROM provider.providers p
      WHERE p.kit_payment_status = 'PAID'
        AND (p.kit_collection_status = 'PENDING' OR p.kit_collection_status IS NULL OR p.kit_collection_status = 'NOT_APPLICABLE')
        AND p.deleted_at IS NULL
    `;
    const params: any[] = [];
    if (search) {
      params.push(`%${search}%`);
      query += ` AND (p.kit_collection_id ILIKE $1 OR p.id::text ILIKE $1)`;
    }
    query += ` ORDER BY p.kit_payment_date DESC NULLS LAST, p.updated_at DESC`;

    const result = await db.query(query, params);
    const rows = result.rows;

    const userIds = [...new Set(rows.map(r => String(r.user_id)).filter(Boolean))];
    const users = await getUsersBatch(userIds).catch(() => []);
    const userMap = new Map<string, ResolvedUser>(users.map((u: any) => [String(u.id || u._id), u]));

    let enriched = rows.map(r => {
      const u = userMap.get(String(r.user_id));
      return {
        provider_id: r.id,
        provider_name: u?.name || 'Partner',
        phone: u?.phone || '',
        collection_id: r.kit_collection_id || '—',
        kit_payment_status: r.kit_payment_status || 'PAID',
        kit_payment_id: r.kit_payment_id || '—',
        kit_collection_status: 'PENDING',
        kit_payment_date: r.kit_payment_date || r.updated_at,
      };
    });

    if (search) {
      const sLower = search.toLowerCase();
      enriched = enriched.filter(e =>
        e.collection_id.toLowerCase().includes(sLower) ||
        e.provider_name.toLowerCase().includes(sLower) ||
        e.phone.includes(sLower) ||
        e.provider_id.includes(sLower)
      );
    }

    res.json(enriched);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const getKitCollectionHistory = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const search = req.query.search ? String(req.query.search).trim() : '';

    let query = `
      SELECT p.id, p.user_id, p.kit_collection_id, p.kit_collection_status, p.kit_payment_status, p.kit_payment_date, p.kit_collected_at, p.kit_collected_by_name, p.updated_at
      FROM provider.providers p
      WHERE p.kit_collection_status = 'COLLECTED'
        AND p.deleted_at IS NULL
    `;
    const params: any[] = [];
    if (search) {
      params.push(`%${search}%`);
      query += ` AND (p.kit_collection_id ILIKE $1 OR p.id::text ILIKE $1 OR p.kit_collected_by_name ILIKE $1)`;
    }
    query += ` ORDER BY p.kit_collected_at DESC NULLS LAST, p.updated_at DESC`;

    const result = await db.query(query, params);
    const rows = result.rows;

    const userIds = [...new Set(rows.map(r => String(r.user_id)).filter(Boolean))];
    const users = await getUsersBatch(userIds).catch(() => []);
    const userMap = new Map<string, ResolvedUser>(users.map((u: any) => [String(u.id || u._id), u]));

    let enriched = rows.map(r => {
      const u = userMap.get(String(r.user_id));
      return {
        provider_id: r.id,
        provider_name: u?.name || 'Partner',
        phone: u?.phone || '',
        collection_id: r.kit_collection_id || '—',
        kit_payment_status: r.kit_payment_status || 'PAID',
        kit_collection_status: 'COLLECTED',
        collected_at: r.kit_collected_at || r.updated_at,
        confirmed_by: r.kit_collected_by_name || 'Admin',
        kit_payment_date: r.kit_payment_date,
      };
    });

    if (search) {
      const sLower = search.toLowerCase();
      enriched = enriched.filter(e =>
        e.collection_id.toLowerCase().includes(sLower) ||
        e.provider_name.toLowerCase().includes(sLower) ||
        e.phone.includes(sLower) ||
        e.provider_id.includes(sLower) ||
        e.confirmed_by.toLowerCase().includes(sLower)
      );
    }

    res.json(enriched);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const confirmKitCollection = async (req: AuthRequest, res: Response): Promise<void> => {
  const db = getDb();
  const client = await db.connect();
  try {
    const { collection_id, provider_id } = req.body;
    const adminId = req.user?.id || req.user?._id || null;
    const adminName = req.user?.name || (req.user as any)?.email || 'Operations Admin';

    if (!collection_id && !provider_id) {
      res.status(400).json({ message: 'Collection ID or Provider ID is required' });
      return;
    }

    await client.query('BEGIN');

    // Lock and verify provider row
    const provRes = await client.query(
      `SELECT p.*
       FROM provider.providers p
       WHERE (
         (p.kit_collection_id IS NOT NULL AND UPPER(TRIM(p.kit_collection_id)) = UPPER(TRIM($1))) 
         OR p.id = public.try_uuid($2)
       )
         AND p.deleted_at IS NULL
       FOR UPDATE`,
      [collection_id ? String(collection_id).trim() : '', provider_id ? String(provider_id).trim() : '00000000-0000-0000-0000-000000000000']
    );

    const provider = provRes.rows[0];
    if (!provider) {
      await client.query('ROLLBACK');
      res.status(404).json({ message: 'No provider found matching the provided Collection ID or Provider ID.' });
      return;
    }

    if (provider.kit_payment_status !== 'PAID') {
      await client.query('ROLLBACK');
      res.status(400).json({ message: 'Kit payment has not been completed (status is not PAID) for this provider.' });
      return;
    }

    // Idempotency: if already confirmed, commit and return without duplicate audit or notifications
    if (provider.kit_collection_status === 'COLLECTED') {
      await client.query('COMMIT');
      res.json({
        success: true,
        message: 'Kit was already confirmed as collected',
        collection_status: 'COLLECTED',
        collection_id: provider.kit_collection_id,
        collected_at: provider.kit_collected_at,
        confirmed_by: provider.kit_collected_by_name || 'Admin',
        provider_id: provider.id
      });
      return;
    }

    // 1. Update provider status to COLLECTED
    const updateRes = await client.query(
      `UPDATE provider.providers
       SET kit_collection_status = 'COLLECTED',
           kit_collected_at = NOW(),
           kit_collected_by = $1,
           kit_collected_by_name = $2,
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [adminId, adminName, provider.id]
    );

    const updated = updateRes.rows[0];

    // 2. Transactional audit log insertion
    await client.query(
      `INSERT INTO provider.kit_collection_audit_logs (
         provider_id, collection_id, action, admin_id, admin_name, metadata
       ) VALUES ($1, $2, 'COLLECTED', $3, $4, $5)`,
      [
        provider.id,
        updated.kit_collection_id,
        adminId,
        adminName,
        JSON.stringify({
          kit_payment_id: provider.kit_payment_id,
          kit_payment_date: provider.kit_payment_date,
          confirmed_at: new Date()
        })
      ]
    );

    await client.query('COMMIT');

    // 3. Send in-app notification AFTER successful commit
    sendProviderNotification(
      provider.user_id,
      'Provider Kit Collected ✓',
      'Your BharatClap Starter Kit has been verified and collected. Please choose your Access Plan to complete onboarding.',
      'KIT_COLLECTED'
    ).catch(() => {});

    res.json({
      success: true,
      message: 'Provider Visited & Kit Collected',
      collection_status: 'COLLECTED',
      collection_id: updated.kit_collection_id,
      collected_at: updated.kit_collected_at,
      confirmed_by: adminName,
      provider_id: updated.id
    });
  } catch (error: any) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // rollback catch
    }
    res.status(500).json({ message: error.message });
  } finally {
    client.release();
  }
};

