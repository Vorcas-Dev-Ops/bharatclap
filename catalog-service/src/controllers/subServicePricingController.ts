import { Request, Response } from 'express';
import { SubServiceRepository, validatePricingConfig } from '../repositories/subServiceRepository';
import { invalidateSubServiceCacheSelective } from '../utils/cacheManager';

// All handlers below are admin-only (mounted behind protect + admin).

const parseJsonBody = (req: Request): any => {
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body || '{}'); } catch { return {}; }
  }
  return req.body || {};
};

// @desc    Read a subservice's pricing model (type, config, groups, addons)
// @route   GET /api/sub-services/:id/pricing
// @access  Private/Admin
export const getPricing = async (req: Request, res: Response): Promise<void> => {
  try {
    const sub = await SubServiceRepository.findById(String(req.params.id));
    if (!sub) {
      res.status(404).json({ message: 'Sub-service not found' });
      return;
    }
    res.json({
      subservice_id: sub.id,
      pricing_model_type: sub.pricing_model_type,
      pricing_config: sub.pricing_config,
      option_groups: sub.option_groups,
      addons: sub.addons,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Set/replace the pricing model (type + config)
// @route   PUT /api/sub-services/:id/pricing
// @access  Private/Admin
export const updatePricing = async (req: Request, res: Response): Promise<void> => {
  try {
    const sub = await SubServiceRepository.findById(String(req.params.id));
    if (!sub) {
      res.status(404).json({ message: 'Sub-service not found' });
      return;
    }
    const body = parseJsonBody(req);
    const type = body.pricing_model_type ?? sub.pricing_model_type;
    if (type !== 'fixed_package' && type !== 'time_block') {
      res.status(400).json({ message: "pricing_model_type must be 'fixed_package' or 'time_block'" });
      return;
    }
    // A type switch without an explicit config resets to {} so the row can
    // never keep a config that violates the new model's CHECK.
    const config = body.pricing_config !== undefined
      ? (typeof body.pricing_config === 'string' ? JSON.parse(body.pricing_config || '{}') : body.pricing_config)
      : (type !== sub.pricing_model_type ? {} : sub.pricing_config);
    const errors = validatePricingConfig(type, config || {});
    if (errors.length > 0) {
      res.status(400).json({ message: errors.join('; ') });
      return;
    }

    const updated = await SubServiceRepository.update(sub.id, {
      pricing_model_type: type,
      pricing_config: config || {},
    });
    await invalidateSubServiceCacheSelective(sub.id, updated?.service_id);
    res.json(updated);
  } catch (error: any) {
    if (error?.code === '22P02') {
      res.status(400).json({ message: 'pricing_config must be valid JSON' });
      return;
    }
    res.status(500).json({ message: error.message });
  }
};

/* ---------------------------- option groups ---------------------------- */

// @desc    List option groups
// @route   GET /api/sub-services/:id/option-groups
// @access  Private/Admin
export const listOptionGroups = async (req: Request, res: Response): Promise<void> => {
  try {
    const sub = await SubServiceRepository.findById(String(req.params.id));
    if (!sub) {
      res.status(404).json({ message: 'Sub-service not found' });
      return;
    }
    res.json(sub.option_groups);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Create an option group
// @route   POST /api/sub-services/:id/option-groups
// @access  Private/Admin
export const createOptionGroup = async (req: Request, res: Response): Promise<void> => {
  try {
    const sub = await SubServiceRepository.findById(String(req.params.id));
    if (!sub) {
      res.status(404).json({ message: 'Sub-service not found' });
      return;
    }
    const body = parseJsonBody(req);
    if (!body.name || !Array.isArray(body.choices) || body.choices.length === 0) {
      res.status(400).json({ message: 'name and non-empty choices[] are required' });
      return;
    }
    // Idempotent replace-all on the existing set + the new group keeps the
    // UNIQUE(subservice_id, name) contract intact.
    const groups = [...sub.option_groups.filter((g: any) => g.name !== body.name), {
      name: body.name,
      required: body.required,
      choices: body.choices,
      sort_order: body.sort_order,
    }];
    await SubServiceRepository.replaceOptionGroups(sub.id, groups);
    await invalidateSubServiceCacheSelective(sub.id, sub.service_id);
    const fresh = await SubServiceRepository.findById(sub.id);
    res.status(201).json(fresh?.option_groups ?? []);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update an option group
// @route   PUT /api/sub-services/:id/option-groups/:groupId
// @access  Private/Admin
export const updateOptionGroup = async (req: Request, res: Response): Promise<void> => {
  try {
    const sub = await SubServiceRepository.findById(String(req.params.id));
    if (!sub) {
      res.status(404).json({ message: 'Sub-service not found' });
      return;
    }
    const body = parseJsonBody(req);
    const updated = await SubServiceRepository.upsertOptionGroup(sub.id, String(req.params.groupId), {
      name: body.name,
      required: body.required,
      choices: body.choices,
      sort_order: body.sort_order,
    });
    if (!updated) {
      res.status(404).json({ message: 'Option group not found' });
      return;
    }
    await invalidateSubServiceCacheSelective(sub.id, sub.service_id);
    res.json(updated);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete an option group
// @route   DELETE /api/sub-services/:id/option-groups/:groupId
// @access  Private/Admin
export const deleteOptionGroup = async (req: Request, res: Response): Promise<void> => {
  try {
    const sub = await SubServiceRepository.findById(String(req.params.id));
    if (!sub) {
      res.status(404).json({ message: 'Sub-service not found' });
      return;
    }
    const removed = await SubServiceRepository.deleteOptionGroup(sub.id, String(req.params.groupId));
    if (!removed) {
      res.status(404).json({ message: 'Option group not found' });
      return;
    }
    await invalidateSubServiceCacheSelective(sub.id, sub.service_id);
    res.json({ message: 'Option group removed' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/* ------------------------------- addons -------------------------------- */

// @desc    List add-on references (with accessory price/status snapshot)
// @route   GET /api/sub-services/:id/addons
// @access  Private/Admin
export const listAddons = async (req: Request, res: Response): Promise<void> => {
  try {
    const sub = await SubServiceRepository.findById(String(req.params.id));
    if (!sub) {
      res.status(404).json({ message: 'Sub-service not found' });
      return;
    }
    res.json(sub.addons);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Reference an accessory as an add-on on this subservice
// @route   POST /api/sub-services/:id/addons
// @access  Private/Admin
export const addAddon = async (req: Request, res: Response): Promise<void> => {
  try {
    const sub = await SubServiceRepository.findById(String(req.params.id));
    if (!sub) {
      res.status(404).json({ message: 'Sub-service not found' });
      return;
    }
    const body = parseJsonBody(req);
    const accessoryId = body.accessory_id ?? body.accessoryId;
    if (!accessoryId) {
      res.status(400).json({ message: 'accessory_id is required' });
      return;
    }
    const extraMinutes = Number(body.extra_minutes ?? body.extraMinutes ?? 0) || 0;
    if (extraMinutes < 0) {
      res.status(400).json({ message: 'extra_minutes must be >= 0' });
      return;
    }
    const added = await SubServiceRepository.addAddon(sub.id, String(accessoryId), extraMinutes, body.sort_order);
    if (!added) {
      res.status(400).json({ message: 'Accessory not found' });
      return;
    }
    await invalidateSubServiceCacheSelective(sub.id, sub.service_id);
    const fresh = await SubServiceRepository.findById(sub.id);
    res.status(201).json(fresh?.addons ?? []);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update an add-on reference (extra_minutes / sort_order)
// @route   PUT /api/sub-services/:id/addons/:accessoryId
// @access  Private/Admin
export const updateAddon = async (req: Request, res: Response): Promise<void> => {
  try {
    const sub = await SubServiceRepository.findById(String(req.params.id));
    if (!sub) {
      res.status(404).json({ message: 'Sub-service not found' });
      return;
    }
    const body = parseJsonBody(req);
    if (body.extra_minutes !== undefined && (Number(body.extra_minutes) < 0 || !Number.isFinite(Number(body.extra_minutes)))) {
      res.status(400).json({ message: 'extra_minutes must be a number >= 0' });
      return;
    }
    const ok = await SubServiceRepository.updateAddon(sub.id, String(req.params.accessoryId), {
      extra_minutes: body.extra_minutes,
      sort_order: body.sort_order,
    });
    if (!ok) {
      res.status(404).json({ message: 'Add-on reference not found' });
      return;
    }
    await invalidateSubServiceCacheSelective(sub.id, sub.service_id);
    const fresh = await SubServiceRepository.findById(sub.id);
    res.json(fresh?.addons ?? []);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Remove an add-on reference
// @route   DELETE /api/sub-services/:id/addons/:accessoryId
// @access  Private/Admin
export const removeAddon = async (req: Request, res: Response): Promise<void> => {
  try {
    const sub = await SubServiceRepository.findById(String(req.params.id));
    if (!sub) {
      res.status(404).json({ message: 'Sub-service not found' });
      return;
    }
    const removed = await SubServiceRepository.removeAddon(sub.id, String(req.params.accessoryId));
    if (!removed) {
      res.status(404).json({ message: 'Add-on reference not found' });
      return;
    }
    await invalidateSubServiceCacheSelective(sub.id, sub.service_id);
    res.json({ message: 'Add-on reference removed' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
