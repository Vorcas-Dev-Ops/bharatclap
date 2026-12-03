import { Request, Response } from 'express';
import {
  ServiceRelationRepository,
  ServiceRelationInput,
} from '../repositories/serviceRelationRepository';
import { getCache, setCache } from '../config/redis';
import {
  invalidateServiceCacheSelective,
  recordCacheHit,
  recordCacheMiss,
  getCatalogVersion,
} from '../utils/cacheManager';

// All handlers below share the booking-overview contract: bare array/object on
// success, { message } on failure, 404 when the service itself does not exist.

const parseJsonBody = (req: Request): any => {
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body || '{}'); } catch { return {}; }
  }
  return req.body || {};
};

/**
 * Accepts [{ related_service_id, is_active }] or ["<serviceId>", ...] so the
 * admin UI can send the ordered set in whichever shape is convenient.
 */
const normaliseItems = (body: any): ServiceRelationInput[] | null => {
  const source = Array.isArray(body) ? body : Array.isArray(body?.relations) ? body.relations : null;
  if (!source) return null;
  return source.map((item: any) => {
    if (typeof item === 'string') return { related_service_id: item };
    return {
      related_service_id: String(item?.related_service_id ?? item?.id ?? ''),
      is_active: item?.is_active === undefined ? undefined : Boolean(item.is_active),
    };
  });
};

// @desc    Get the admin-configured recommendations for a service
// @route   GET /api/services/:serviceId/related
// @access  Public
export const getRelatedServices = async (req: Request, res: Response): Promise<void> => {
  const startTime = Date.now();
  try {
    const serviceId = String(req.params.serviceId);
    const version = await getCatalogVersion();
    const cacheKey = `catalog:v${version}:related:${serviceId}`;
    const cachedData = await getCache(cacheKey);

    if (cachedData) {
      recordCacheHit(cacheKey);
      res.json(JSON.parse(cachedData));
      return;
    }

    const relatedServices = await ServiceRelationRepository.findRelatedServices(serviceId);

    // An empty rail is a valid answer; only an unknown service is a 404.
    if (relatedServices.length === 0) {
      const resolved = await ServiceRelationRepository.resolveServiceId(serviceId);
      if (!resolved) {
        res.status(404).json({ message: 'Service not found' });
        return;
      }
    }

    await setCache(cacheKey, relatedServices, 3600);
    recordCacheMiss(cacheKey, Date.now() - startTime);
    res.json(relatedServices);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get every relationship for a service, inactive included
// @route   GET /api/services/:serviceId/relations
// @access  Private/Admin
export const getServiceRelations = async (req: Request, res: Response): Promise<void> => {
  try {
    const serviceId = await ServiceRelationRepository.resolveServiceId(String(req.params.serviceId));
    if (!serviceId) {
      res.status(404).json({ message: 'Service not found' });
      return;
    }
    res.json(await ServiceRelationRepository.findRelations(serviceId));
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Replace the ordered recommendation set for a service
// @route   PUT /api/services/:serviceId/relations
// @access  Private/Admin
export const setServiceRelations = async (req: Request, res: Response): Promise<void> => {
  try {
    const serviceId = await ServiceRelationRepository.resolveServiceId(String(req.params.serviceId));
    if (!serviceId) {
      res.status(404).json({ message: 'Service not found' });
      return;
    }

    const items = normaliseItems(parseJsonBody(req));
    if (items === null) {
      res.status(400).json({ message: 'relations must be an array of related service ids' });
      return;
    }

    const result = await ServiceRelationRepository.replaceRelations(serviceId, items);
    if (!result.ok) {
      res.status(400).json({ message: result.message });
      return;
    }

    await invalidateServiceCacheSelective(serviceId);
    res.json(result.relations);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Activate/deactivate or reorder a single relationship
// @route   PATCH /api/services/:serviceId/relations/:relationId
// @access  Private/Admin
export const updateServiceRelation = async (req: Request, res: Response): Promise<void> => {
  try {
    const serviceId = await ServiceRelationRepository.resolveServiceId(String(req.params.serviceId));
    if (!serviceId) {
      res.status(404).json({ message: 'Service not found' });
      return;
    }

    const body = parseJsonBody(req);
    const isActive = body.is_active === undefined ? undefined : Boolean(body.is_active);
    const displayOrder = body.display_order === undefined ? undefined : Number(body.display_order);

    if (isActive === undefined && displayOrder === undefined) {
      res.status(400).json({ message: 'Provide is_active and/or display_order' });
      return;
    }
    if (displayOrder !== undefined && !Number.isFinite(displayOrder)) {
      res.status(400).json({ message: 'display_order must be a number' });
      return;
    }

    const updated = await ServiceRelationRepository.updateRelation(
      serviceId,
      String(req.params.relationId),
      { is_active: isActive, display_order: displayOrder }
    );
    if (!updated) {
      res.status(404).json({ message: 'Relationship not found' });
      return;
    }

    await invalidateServiceCacheSelective(serviceId);
    res.json(updated);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Remove a single relationship
// @route   DELETE /api/services/:serviceId/relations/:relationId
// @access  Private/Admin
export const deleteServiceRelation = async (req: Request, res: Response): Promise<void> => {
  try {
    const serviceId = await ServiceRelationRepository.resolveServiceId(String(req.params.serviceId));
    if (!serviceId) {
      res.status(404).json({ message: 'Service not found' });
      return;
    }

    const removed = await ServiceRelationRepository.deleteRelation(
      serviceId,
      String(req.params.relationId)
    );
    if (!removed) {
      res.status(404).json({ message: 'Relationship not found' });
      return;
    }

    await invalidateServiceCacheSelective(serviceId);
    res.json({ message: 'Relationship removed successfully' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
