import { Request, Response } from 'express';
import axios from 'axios';
import { ENV } from '../config/env';
import { Logger } from '../logger/logger';

// ponytail: proxy all chart requests to booking-service which has the real aggregation queries
const headers = { 'x-internal-service-key': ENV.INTERNAL_SERVICE_KEY };

async function proxyChart(endpoint: string, req: Request, res: Response) {
  try {
    const qs = new URLSearchParams(req.query as any).toString();
    const url = `${ENV.BOOKING_SERVICE_URL}/api/admin/charts/${endpoint}${qs ? `?${qs}` : ''}`;
    const result = await axios.get(url, { headers, timeout: 6000 });
    res.json(result.data);
  } catch (err: any) {
    const status = err?.response?.status || 500;
    const detail = err?.response?.data?.message || err?.message || 'Chart data unavailable';
    Logger.warn(`[ChartsController] proxy to booking-service /${endpoint} failed`, { status, detail });
    // Only deliberate 4xx upstream messages are surfaced; anything else is sanitized
    const msg = status >= 400 && status < 500 ? detail : 'Chart data unavailable';
    res.status(status >= 500 ? 502 : status).json({ success: false, message: msg });
  }
}

export class ChartsController {
  static getRevenueChart(req: Request, res: Response) { return proxyChart('revenue-chart', req, res); }
  static getBookingChart(req: Request, res: Response) { return proxyChart('booking-chart', req, res); }
  static getOrderStatusChart(req: Request, res: Response) { return proxyChart('order-status', req, res); }
  static getServiceDistributionChart(req: Request, res: Response) { return proxyChart('service-distribution', req, res); }
  static getProviderPerformanceChart(req: Request, res: Response) { return proxyChart('provider-performance', req, res); }
  static getPeakTimeHeatmapChart(req: Request, res: Response) { return proxyChart('peak-time-heatmap', req, res); }
  static getRecentReviewsChart(req: Request, res: Response) { return proxyChart('recent-reviews', req, res); }
}
