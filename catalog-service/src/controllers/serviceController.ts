import { Request, Response } from 'express';
import { ServiceRepository } from '../repositories/serviceRepository';
import { GenderPolicyError, parseGenderQuery, parseCatalogScope, listingAudience, readApplicability, creationApplicability } from '../utils/genderPolicy';
import { CategoryRepository } from '../repositories/categoryRepository';
import { SubServiceRepository } from '../repositories/subServiceRepository';
import { getCache, setCache } from '../config/redis';
import {
  invalidateServiceCacheSelective,
  recordCacheHit,
  recordCacheMiss,
  getCacheMetricsSummary,
  getCatalogVersion,
  acquireRebuildLock,
  releaseRebuildLock,
  getPrometheusMetrics,
} from '../utils/cacheManager';
import { processAndStoreImage, deleteStoredImage, deleteMultipleStoredImages } from '../utils/imageStorage';

// @desc    Get all services (optionally filter by category)
// @route   GET /api/services?category_id=xxx
// @access  Public
export const getServices = async (req: Request, res: Response): Promise<void> => {
  try {
    const explicitGender = parseGenderQuery(req.query.gender, req.query);
    const requestedCategoryId = parseCatalogScope(req.query.category_id);
    const category = requestedCategoryId ? await CategoryRepository.findById(requestedCategoryId) : undefined;
    if (requestedCategoryId && !category) {
      res.status(404).json({ message: 'Category not found' });
      return;
    }
    const categoryId = category?.id;
    const adminView = res.locals.catalogAdminView === true;
    const gender = listingAudience(explicitGender, category, adminView);
    const includeInactive = req.query.includeInactive === 'true';
    const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
    const limit = Math.max(1, Math.floor(Number(req.query.limit) || 100));
    const version = await getCatalogVersion();
    const cacheKey = `catalog:services:gender-v2:v${version}:cat:${categoryId ?? 'all'}:gender:${gender ?? 'all'}:inactive:${includeInactive}:admin:${adminView}:page:${page}:limit:${limit}`;
    const cachedData = await getCache(cacheKey);

    if (cachedData) {
      res.json(JSON.parse(cachedData));
      return;
    }

    const services = await ServiceRepository.findServices({
      categoryId,
      gender,
      includeInactive,
      page,
      limit,
    });

    await setCache(cacheKey, services, 3600); // 1 hour TTL
    res.json(services);
  } catch (error: any) {
    if (error instanceof GenderPolicyError) {
      res.status(error.status).json({ message: error.message, code: error.code });
      return;
    }
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get single service by ID
// @route   GET /api/services/:id
// @access  Public
export const getServiceById = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const cacheKey = `catalog:services:id:${id}`;
    const cachedData = await getCache(cacheKey);

    if (cachedData) {
      res.json(JSON.parse(cachedData));
      return;
    }

    const service = await ServiceRepository.findById(id);
    if (!service) {
      res.status(404).json({ message: 'Service not found' });
      return;
    }

    await setCache(cacheKey, service, 3600);
    res.json(service);
  } catch (error: any) {
    if (error instanceof GenderPolicyError) {
      res.status(error.status).json({ message: error.message, code: error.code });
      return;
    }
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get complete booking overview bundle for a service in ONE API call
// @route   GET /api/services/booking-overview/:id
// @access  Public
export const getBookingOverviewBundle = async (req: Request, res: Response): Promise<void> => {
  const startTime = Date.now();
  try {
    const serviceId = req.params.id as string;
    const version = await getCatalogVersion();
    const cacheKey = `catalog:v${version}:booking-overview:${serviceId}`;
    const cachedData = await getCache(cacheKey);

    if (cachedData) {
      recordCacheHit(cacheKey);
      res.json(JSON.parse(cachedData));
      return;
    }

    // Cache Stampede Mutex Lock: Ensure only 1 worker rebuilds cache during miss
    const acquiredLock = await acquireRebuildLock(serviceId, 5000);
    if (!acquiredLock) {
      await new Promise((r) => setTimeout(r, 120));
      const retryCached = await getCache(cacheKey);
      if (retryCached) {
        recordCacheHit(cacheKey);
        res.json(JSON.parse(retryCached));
        return;
      }
    }

    // 1. Fetch target service
    const targetService = await ServiceRepository.findById(serviceId);
    if (!targetService) {
      if (acquiredLock) await releaseRebuildLock(serviceId);
      res.status(404).json({ message: 'Service not found' });
      return;
    }

    const categoryId = targetService.category_id;

    // 2. Concurrently fetch related category services & subservices
    const [relatedServices, subServices] = await Promise.all([
      categoryId
        ? ServiceRepository.findServices({ categoryId, featured: true, limit: 10 })
        : Promise.resolve([]),
      SubServiceRepository.findSubServices({ serviceId }),
    ]);

    const bundle = {
      service: targetService,
      relatedServices: relatedServices.map((s: any) => ({
        id: s.id,
        _id: s.id,
        title: s.service_name,
        image: (s.images && s.images[0]) || '',
        description: s.description,
        price: s.base_price ?? 0,
      })),
      subServices: subServices.map((item: any) => ({
        id: String(item.id),
        _id: String(item.id),
        title: item.subservice_name,
        rating: 4.9,
        reviews: '2,400+',
        price: item.packages?.[0]?.base_price ?? item.base_price ?? 0,
        duration: item.packages?.[0]?.duration ?? item.duration ?? '45-60 mins',
        description: item.description,
        image: item.image || (targetService?.images && targetService.images[0]) || targetService?.image || '',
        features: [
          'Expert professional',
          'High-quality tools',
          'Mess-free experience',
          'Satisfaction guarantee',
        ],
        preparations: (item.service_preparations || []).map((p: any) => ({
          title: p.title,
          isMandatory: p.is_mandatory ?? p.isMandatory ?? false,
        })),
      })),
    };

    await setCache(cacheKey, bundle, 3600); // 1 hour TTL in Redis
    if (acquiredLock) await releaseRebuildLock(serviceId);

    recordCacheMiss(cacheKey, Date.now() - startTime);
    res.json(bundle);
  } catch (error: any) {
    if (error instanceof GenderPolicyError) {
      res.status(error.status).json({ message: error.message, code: error.code });
      return;
    }
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get cache metrics summary (JSON)
// @route   GET /api/services/cache-metrics
// @access  Private/Admin
export const getCatalogCacheMetrics = async (req: Request, res: Response): Promise<void> => {
  res.json(getCacheMetricsSummary());
};

// @desc    Get Prometheus metrics
// @route   GET /api/services/metrics/prometheus
// @access  Public
export const getCatalogPrometheusMetrics = async (req: Request, res: Response): Promise<void> => {
  res.setHeader('Content-Type', 'text/plain; version=0.0.4');
  res.send(getPrometheusMetrics());
};

// @desc    Create a new service
// @route   POST /api/services
// @access  Private/Admin
export const createService = async (req: Request, res: Response): Promise<void> => {
  let newlyUploadedImages: string[] = [];
  try {
    const {
      category_id,
      service_name,
      slug,
      description,
      base_price,
      duration,
      images,
      is_featured,
      status
    } = req.body;

    const categoryExists = await CategoryRepository.findById(category_id);
    if (!categoryExists) {
      res.status(400).json({ message: 'Category not found' });
      return;
    }

    const genderApplicability = creationApplicability(readApplicability(req.body), categoryExists);

    const rawImagesList: string[] = Array.isArray(images)
      ? images
      : (images ? [images] : (req.body.image ? [req.body.image] : []));

    const itemSlug = slug || service_name?.toLowerCase().replace(/ /g, '-').replace(/[^\w-]+/g, '') || 'service';
    const processedImages: string[] = [];

    for (const rawImg of rawImagesList) {
      if (typeof rawImg === 'string' && rawImg.startsWith('data:image/')) {
        const storedUrl = await processAndStoreImage(rawImg, 'services', itemSlug);
        if (storedUrl) {
          processedImages.push(storedUrl);
          newlyUploadedImages.push(storedUrl);
        }
      } else if (rawImg) {
        processedImages.push(rawImg);
      }
    }

    try {
      const service = await ServiceRepository.create({
        categoryId: categoryExists.id,
        serviceName: service_name,
        slug,
        description,
        basePrice: parseFloat(base_price || 0),
        duration: Number(duration) || 0,
        images: processedImages,
        isFeatured: is_featured,
        genderApplicability,
        status,
      });

      // Selective Invalidation for the new service & its category
      await invalidateServiceCacheSelective(service.id, categoryExists.id);

      res.status(201).json(service);
    } catch (dbErr: any) {
      // Rollback newly uploaded images on DB failure
      deleteMultipleStoredImages(newlyUploadedImages).catch(() => {});
      throw dbErr;
    }
  } catch (error: any) {
    if (error instanceof GenderPolicyError) {
      res.status(error.status).json({ message: error.message, code: error.code });
      return;
    }
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update a service
// @route   PUT /api/services/:id
// @access  Private/Admin
export const updateService = async (req: Request, res: Response): Promise<void> => {
  let newlyUploadedImages: string[] = [];
  try {
    const id = req.params.id as string;
    const existingService = await ServiceRepository.findById(id);
    if (!existingService) {
      res.status(404).json({ message: 'Service not found' });
      return;
    }

    const {
      category_id,
      service_name,
      slug,
      description,
      base_price,
      duration,
      images,
      is_featured,
      status
    } = req.body;

    let targetCategoryId = existingService.category_id;
    if (category_id) {
      const categoryExists = await CategoryRepository.findById(category_id);
      if (!categoryExists) {
        res.status(400).json({ message: 'Category not found' });
        return;
      }
      targetCategoryId = categoryExists.id;
    }

    const gender = readApplicability(req.body);

    let processedImages: string[] | undefined = undefined;
    if (images !== undefined || req.body.image !== undefined) {
      const rawImagesList: string[] = images
        ? (Array.isArray(images) ? images : [images])
        : (req.body.image ? [req.body.image] : []);

      const itemSlug = slug || service_name || existingService.slug || 'service';
      processedImages = [];

      for (const rawImg of rawImagesList) {
        if (typeof rawImg === 'string' && rawImg.startsWith('data:image/')) {
          const storedUrl = await processAndStoreImage(rawImg, 'services', itemSlug);
          if (storedUrl) {
            processedImages.push(storedUrl);
            newlyUploadedImages.push(storedUrl);
          }
        } else if (rawImg) {
          processedImages.push(rawImg);
        }
      }
    }

    try {
      const updated = await ServiceRepository.update(id, {
        category_id: targetCategoryId,
        service_name,
        slug,
        description,
        base_price: base_price !== undefined ? parseFloat(base_price) : undefined,
        duration: duration !== undefined ? Number(duration) : undefined,
        images: processedImages,
        is_featured,
        gender_applicability: gender,
        status,
      });

      // Selective Invalidation for the target service & its category
      await invalidateServiceCacheSelective(existingService.id, targetCategoryId);

      // Best effort cleanup of any old images that were replaced
      if (processedImages && Array.isArray(existingService.images)) {
        const oldImagesToDelete = existingService.images.filter(
          (oldImg: string) => !processedImages!.includes(oldImg)
        );
        deleteMultipleStoredImages(oldImagesToDelete).catch((err) => {
          console.warn('[SERVICE UPDATE] Old image cleanup warning:', err?.message);
        });
      }

      res.json(updated);
    } catch (dbErr: any) {
      // If DB update fails, remove newly created images so DB still points to old working ones
      deleteMultipleStoredImages(newlyUploadedImages).catch(() => {});
      throw dbErr;
    }
  } catch (error: any) {
    if (error instanceof GenderPolicyError) {
      res.status(error.status).json({ message: error.message, code: error.code });
      return;
    }
    res.status(500).json({ message: error.message });
  }
};

// @desc    Delete a service
// @route   DELETE /api/services/:id
// @access  Private/Admin
export const deleteService = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const service = await ServiceRepository.findById(id);
    if (!service) {
      res.status(404).json({ message: 'Service not found' });
      return;
    }

    await ServiceRepository.softDelete(id);

    // Selective Invalidation for the deleted service & its category
    await invalidateServiceCacheSelective(service.id, service.category_id);

    // ponytail: Retain image files on soft-delete so restored services keep original assets.
    // Permanent deletion is handled during hard purge or maintenance cleanup.

    res.json({ message: 'Service removed (soft delete) successfully' });
  } catch (error: any) {
    if (error instanceof GenderPolicyError) {
      res.status(error.status).json({ message: error.message, code: error.code });
      return;
    }
    res.status(500).json({ message: error.message });
  }
};
