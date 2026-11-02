import { Request, Response } from 'express';
import { NotificationRepository } from '../repositories/notificationRepository';

// @desc    Get all reports
// @route   GET /api/reports
// @access  Private/Admin
export const getReports = async (req: Request, res: Response): Promise<void> => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;

    const reports = await NotificationRepository.findReports(page, limit);
    res.json(reports);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Create report
// @route   POST /api/reports
// @access  Private/Admin
export const createReport = async (req: Request, res: Response): Promise<void> => {
  try {
    const { type, data_json } = req.body;
    const report = await NotificationRepository.createReport(type, data_json);
    res.status(201).json(report);
  } catch (error: any) {
    res.status(400).json({ message: error.message });
  }
};

// @desc    Delete report
// @route   DELETE /api/reports/:id
// @access  Private/Admin
export const deleteReport = async (req: Request, res: Response): Promise<void> => {
  try {
    const success = await NotificationRepository.deleteReport(req.params.id as string);
    if (!success) {
      res.status(404).json({ message: 'Report not found' });
      return;
    }
    res.json({ message: 'Report deleted' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
