import { Request, Response } from 'express';
import {
  ServiceContentRepository,
  ContentSection,
  SectionInput,
} from '../repositories/serviceContentRepository';
import { getCache, setCache } from '../config/redis';
import {
  invalidateServiceCacheSelective,
  recordCacheHit,
  recordCacheMiss,
  getCatalogVersion,
} from '../utils/cacheManager';

// Same contract as the related-services controller: bare object on success,
// { message } on failure, 404 when the service itself does not exist.

const SECTIONS: ContentSection[] = ['steps', 'aftercare', 'faqs'];

const parseJsonBody = (req: Request): any => {
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body || '{}'); } catch { return {}; }
  }
  return req.body || {};
};

/**
 * Accepts { steps: [...], aftercare: [...], faqs: [...] } and keeps only the
 * sections the caller actually sent, so saving one admin tab cannot clear the
 * others. A section must be an array of objects; anything else is rejected
 * before a read path turns it into an accidental wipe.
 */
const normaliseSections = (body: any): Partial<Record<ContentSection, SectionInput[]>> | null => {
  const present = SECTIONS.filter((section) => body[section] !== undefined);
  if (present.length === 0) return null;

  const sections: Partial<Record<ContentSection, SectionInput[]>> = {};
  for (const section of present) {
    const items = body[section];
    if (!Array.isArray(items)) return null;
    sections[section] = items
      .filter((item: any) => item && typeof item === 'object')
      .map((item: any) => ({
        title: item.title,
        description: item.description,
        image: item.image,
        tip: item.tip,
        question: item.question,
        answer: item.answer,
        is_active: item.is_active === undefined ? undefined : Boolean(item.is_active),
      }));
  }
  return sections;
};

// @desc    Get the published detail content for a service
// @route   GET /api/services/:serviceId/content
// @access  Public
export const getServiceContent = async (req: Request, res: Response): Promise<void> => {
  const startTime = Date.now();
  try {
    const serviceId = String(req.params.serviceId);
    const version = await getCatalogVersion();
    const cacheKey = `catalog:v${version}:content:${serviceId}`;
    const cachedData = await getCache(cacheKey);

    if (cachedData) {
      recordCacheHit(cacheKey);
      res.json(JSON.parse(cachedData));
      return;
    }

    const resolved = await ServiceContentRepository.resolveServiceId(serviceId);
    if (!resolved) {
      res.status(404).json({ message: 'Service not found' });
      return;
    }

    // An all-empty payload is a valid answer: the sheet hides every section
    // that has no rows instead of showing a placeholder.
    const content = await ServiceContentRepository.findPublishedContent(resolved);

    await setCache(cacheKey, content, 3600);
    recordCacheMiss(cacheKey, Date.now() - startTime);
    res.json(content);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get every content row for a service, drafts included
// @route   GET /api/services/:serviceId/content/admin
// @access  Private/Admin
export const getServiceContentAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const serviceId = await ServiceContentRepository.resolveServiceId(String(req.params.serviceId));
    if (!serviceId) {
      res.status(404).json({ message: 'Service not found' });
      return;
    }
    res.json(await ServiceContentRepository.findContent(serviceId));
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Replace the submitted content sections of a service
// @route   PUT /api/services/:serviceId/content/admin
// @access  Private/Admin
export const setServiceContent = async (req: Request, res: Response): Promise<void> => {
  try {
    const serviceId = await ServiceContentRepository.resolveServiceId(String(req.params.serviceId));
    if (!serviceId) {
      res.status(404).json({ message: 'Service not found' });
      return;
    }

    const sections = normaliseSections(parseJsonBody(req));
    if (!sections) {
      res.status(400).json({
        message: 'Provide at least one of steps, aftercare or faqs as an array',
      });
      return;
    }

    const result = await ServiceContentRepository.replaceContent(serviceId, sections);
    if (!result.ok) {
      res.status(400).json({ message: result.message });
      return;
    }

    await invalidateServiceCacheSelective(serviceId);
    res.json(result.content);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
