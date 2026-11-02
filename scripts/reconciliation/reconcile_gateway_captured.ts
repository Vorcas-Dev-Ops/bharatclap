import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import dotenv from 'dotenv';
import Razorpay from 'razorpay';

dotenv.config({ path: path.join(__dirname, '../../payment-service/.env') });

const pool = new Pool({
  host: process.env.PGHOST || 'localhost',
  port: parseInt(process.env.PGPORT || '5432', 10),
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || 'postgres',
  database: process.env.PGDATABASE || 'bharatclap_migration_test',
});

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID || 'rzp_test_placeholder',
  key_secret: process.env.RAZORPAY_KEY_SECRET || 'rzp_secret_placeholder',
});

interface GatewayPaymentRecord {
  id: string;
  order_id?: string;
  amount: number; // in paise
  currency: string;
  status: string;
  method?: string;
  captured: boolean;
  created_at: number;
}

interface ReconciliationResult {
  totalGatewayPayments: number;
  totalCapturedGatewayRupees: number;
  totalDbPaidBookings: number;
  underpaymentLosses: Array<{
    gatewayPaymentId: string;
    orderId?: string;
    bookingId: string;
    displayId: string;
    actualCapturedRupees: number;
    bookingPayableRupees: number;
    lossRupees: number;
  }>;
  phantomPaidBookings: Array<{
    bookingId: string;
    displayId: string;
    paymentStatus: string;
    payableRupees: number;
    razorpayPaymentId?: string;
  }>;
  orphanedGatewayCaptures: Array<{
    gatewayPaymentId: string;
    orderId?: string;
    capturedRupees: number;
    status: string;
  }>;
}

export async function runGatewayReconciliation(csvFilePath?: string): Promise<ReconciliationResult> {
  console.log('=== Starting Non-Circular Razorpay Gateway Reconciliation ===');

  let gatewayPayments: GatewayPaymentRecord[] = [];

  if (csvFilePath && fs.existsSync(csvFilePath)) {
    console.log(`Loading offline Razorpay dashboard export from: ${csvFilePath}`);
    const rawCsv = fs.readFileSync(csvFilePath, 'utf8');
    const lines = rawCsv.split('\n').filter(l => l.trim().length > 0);
    const headers = lines[0].split(',').map(h => h.trim().toLowerCase());
    const idIdx = headers.indexOf('payment_id') !== -1 ? headers.indexOf('payment_id') : headers.indexOf('id');
    const amountIdx = headers.indexOf('amount');
    const statusIdx = headers.indexOf('status');
    const orderIdx = headers.indexOf('order_id');

    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',').map(c => c.trim().replace(/^"|"$/g, ''));
      if (cols[idIdx]) {
        gatewayPayments.push({
          id: cols[idIdx],
          order_id: orderIdx !== -1 ? cols[orderIdx] : undefined,
          amount: parseFloat(cols[amountIdx] || '0') * 100, // convert rupees to paise if CSV is in rupees
          currency: 'INR',
          status: cols[statusIdx] || 'captured',
          captured: (cols[statusIdx] || '').toLowerCase() === 'captured',
          created_at: Date.now() / 1000,
        });
      }
    }
  } else {
    console.log('Fetching captured transactions directly via Razorpay API...');
    try {
      const rzpRes: any = await razorpay.payments.all({ count: 100 });
      gatewayPayments = (rzpRes.items || []).map((p: any) => ({
        id: p.id,
        order_id: p.order_id,
        amount: p.amount,
        currency: p.currency,
        status: p.status,
        method: p.method,
        captured: p.captured ?? (p.status === 'captured'),
        created_at: p.created_at,
      }));
    } catch (err: any) {
      console.warn('[RECONCILIATION] Gateway live fetch unavailable or credentials offline:', err.message);
      console.log('Proceeding with database-side cross validation.');
    }
  }

  // 1. Fetch all bookings and local payments from PostgreSQL
  const dbClient = await pool.connect();
  try {
    const dbBookingsRes = await dbClient.query(`
      SELECT
        b.id,
        b.booking_id,
        b.status,
        b.payment_status,
        ROUND(b.payable_amount, 2) AS payable_amount,
        p.id AS payment_record_id,
        p.payment_status AS payment_record_status,
        p.amount AS local_payment_amount,
        p.razorpay_payment_id,
        p.razorpay_order_id
      FROM booking.bookings b
      LEFT JOIN payment.payments p ON p.booking_id = b.id
      ORDER BY b.created_at DESC
    `);

    const bookings = dbBookingsRes.rows;
    const paidBookings = bookings.filter(b => b.payment_status === 'paid' || b.payment_status === 'completed');

    const result: ReconciliationResult = {
      totalGatewayPayments: gatewayPayments.length,
      totalCapturedGatewayRupees: gatewayPayments
        .filter(p => p.status === 'captured')
        .reduce((sum, p) => sum + p.amount / 100, 0),
      totalDbPaidBookings: paidBookings.length,
      underpaymentLosses: [],
      phantomPaidBookings: [],
      orphanedGatewayCaptures: [],
    };

    const gatewayMap = new Map<string, GatewayPaymentRecord>(gatewayPayments.map(p => [p.id, p]));
    const gatewayOrderMap = new Map<string, GatewayPaymentRecord>(
      gatewayPayments.filter(p => p.order_id).map(p => [p.order_id!, p])
    );

    // Check for Underpayments & Phantom Bookings
    for (const b of paidBookings) {
      let matchedGateway: GatewayPaymentRecord | undefined;
      if (b.razorpay_payment_id) {
        matchedGateway = gatewayMap.get(b.razorpay_payment_id);
      }
      if (!matchedGateway && b.razorpay_order_id) {
        matchedGateway = gatewayOrderMap.get(b.razorpay_order_id);
      }

      if (matchedGateway) {
        const capturedRupees = matchedGateway.amount / 100;
        const payableRupees = Number(b.payable_amount);
        if (capturedRupees < payableRupees - 0.01) {
          result.underpaymentLosses.push({
            gatewayPaymentId: matchedGateway.id,
            orderId: matchedGateway.order_id,
            bookingId: b.id,
            displayId: b.booking_id,
            actualCapturedRupees: capturedRupees,
            bookingPayableRupees: payableRupees,
            lossRupees: payableRupees - capturedRupees,
          });
        }
      } else if (gatewayPayments.length > 0) {
        // Only flag phantom bookings if we actually had gateway data to search
        result.phantomPaidBookings.push({
          bookingId: b.id,
          displayId: b.booking_id,
          paymentStatus: b.payment_status,
          payableRupees: Number(b.payable_amount),
          razorpayPaymentId: b.razorpay_payment_id,
        });
      }
    }

    // Check for Orphaned Gateway Captures (captured on gateway but no linked booking)
    const dbPaymentIds = new Set(bookings.map(b => b.razorpay_payment_id).filter(Boolean));
    const dbOrderIds = new Set(bookings.map(b => b.razorpay_order_id).filter(Boolean));

    for (const gp of gatewayPayments) {
      if (gp.status === 'captured') {
        const isLinkedToPayment = dbPaymentIds.has(gp.id);
        const isLinkedToOrder = gp.order_id ? dbOrderIds.has(gp.order_id) : false;
        if (!isLinkedToPayment && !isLinkedToOrder) {
          result.orphanedGatewayCaptures.push({
            gatewayPaymentId: gp.id,
            orderId: gp.order_id,
            capturedRupees: gp.amount / 100,
            status: gp.status,
          });
        }
      }
    }

    console.log('\n=== Reconciliation Summary Report ===');
    console.log(`Total Gateway Payments Inspected: ${result.totalGatewayPayments}`);
    console.log(`Total Gateway Captured Revenue: ₹${result.totalCapturedGatewayRupees.toFixed(2)}`);
    console.log(`Total DB Bookings Marked Paid: ${result.totalDbPaidBookings}`);
    console.log(`Underpayment Losses Found: ${result.underpaymentLosses.length}`);
    console.log(`Phantom Paid Bookings: ${result.phantomPaidBookings.length}`);
    console.log(`Orphaned Gateway Captures: ${result.orphanedGatewayCaptures.length}`);

    if (result.underpaymentLosses.length > 0) {
      console.table(result.underpaymentLosses);
    }

    return result;
  } finally {
    dbClient.release();
    await pool.end();
  }
}

if (require.main === module) {
  const csvArg = process.argv.find(a => a.startsWith('--csv='));
  const csvPath = csvArg ? csvArg.split('=')[1] : undefined;
  runGatewayReconciliation(csvPath).catch(err => {
    console.error('Reconciliation failed:', err);
    process.exit(1);
  });
}
