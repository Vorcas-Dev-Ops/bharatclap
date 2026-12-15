"use client";

import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { X, Layers, Save, Tag, Activity, Palette, DollarSign, Clock, ImageIcon, Users, Upload, Plus, Trash2 } from 'lucide-react';
import { fileToOptimizedDataUrl, optimizeDataUrl } from '@/utils/imageCompressor';
import DescriptionField from '../common/DescriptionField';
import { GENDER_APPLICABILITIES, initialServiceApplicability } from '@/lib/genderApplicability';

interface ServiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  service: any | null;
  category: any;
  onSave: (service: any) => void;
}

const ServiceModal: React.FC<ServiceModalProps> = ({ isOpen, onClose, service, category, onSave }) => {
  const [mounted, setMounted] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [urlInput, setUrlInput] = useState('');
  const initializedRecord = useRef<string | null>(null);
  const applicabilityChosen = useRef(false);
  const [formData, setFormData] = useState({
    service_name: '',
    slug: '',
    base_price: '',
    description: '',
    duration: '',
    images: '', // stored as comma-separated in input
    is_featured: false,
    genderApplicability: initialServiceApplicability(null, category),
    status: 'active'
  });


  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (isOpen) document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = 'unset'; };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      const recordKey = service ? String(service.id || service._id) : 'new';
      if (initializedRecord.current === recordKey) {
        if (!service && !applicabilityChosen.current) {
          setFormData(prev => ({ ...prev, genderApplicability: initialServiceApplicability(null, category) }));
        }
        return;
      }
      initializedRecord.current = recordKey;
      applicabilityChosen.current = false;
      if (service) {
        const imagesValue = service.images || service.image || service.image_url || service.imageUrl || '';
        setFormData({
          service_name: service.service_name || '',
          slug: service.slug || '',
          base_price: String(service.base_price) || '',
          description: service.description || '',
          duration: String(service.duration) || '',
          images: Array.isArray(imagesValue) 
            ? imagesValue.join(', ') 
            : String(imagesValue),
          is_featured: service.is_featured || false,
          genderApplicability: initialServiceApplicability(service, category),
          status: service.status || 'active'
        });



      } else {
        setFormData({
          service_name: '',
          slug: '',
          base_price: '',
          description: '',
          duration: '',
          images: '',
          is_featured: false,
          genderApplicability: initialServiceApplicability(null, category),
          status: 'active'
        });

      }
    } else {
      initializedRecord.current = null;
    }
  }, [isOpen, service, category]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if ((category?.requiresGenderSelection || service) && !formData.genderApplicability) return;
    const rawImages = formData.images.split(',').map(s => s.trim()).filter(s => s !== '');
    const optimizedImages = await Promise.all(
      rawImages.map(async (img) => {
        if (img.startsWith('data:image/')) {
          return await optimizeDataUrl(img, 1200, 1200, 0.85);
        }
        return img;
      })
    );

    onSave({
      ...formData,
      category_id: category.id || category._id,
      base_price: Number(formData.base_price),
      duration: Number(formData.duration),
      images: optimizedImages,
      genderApplicability: (category.requiresGenderSelection || service) ? formData.genderApplicability || undefined : undefined,
    });
    // NOTE: do NOT call onClose() here — parent's async onSave handler closes the modal on success
  };

  if (!mounted || !isOpen) return null;

  return createPortal(
    <AnimatePresence>
      <div className="fixed inset-0 z-[9990] flex items-center justify-center p-4 pointer-events-none">
        {/* Backdrop */}
        <motion.div
          key="service-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          className="fixed inset-0 bg-black/60 backdrop-blur-sm pointer-events-auto"
        />

        {/* Modal Content */}
        <motion.div
          key="service-content"
          initial={{ opacity: 0, scale: 0.9, y: 30 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.9, y: 30 }}
          className="relative w-full max-w-xl bg-white rounded-[2.5rem] shadow-2xl overflow-hidden z-[9999] border border-white/20 pointer-events-auto max-h-[90vh] flex flex-col"

        >
          <div className="px-8 pt-6 pb-4 flex justify-between items-center flex-shrink-0 border-b border-gray-50">

            <div>
                <h2 className="text-xl font-black text-gray-900 tracking-tight uppercase tracking-[0.1em]">
                {service ? 'Edit Service' : 'New Service'}
                </h2>
                <p className="text-[9px] font-bold text-blue-600 uppercase tracking-widest mt-0.5">Categorized in {category.category_name}</p>
            </div>
            <button type="button" onClick={onClose} className="p-2 hover:bg-gray-100 rounded-full transition-colors">
              <X size={20} className="text-gray-400" />
            </button>
          </div>

          <form onSubmit={handleSubmit} className="flex-1 overflow-hidden flex flex-col">
            <div className="flex-1 overflow-y-auto px-8 py-6 space-y-4 custom-scrollbar">

            <div className="bg-[#F8FAFC] border border-gray-100 p-6 rounded-[2rem] space-y-4 relative group">
              <div className="space-y-4 relative z-10">
                {/* Service Name */}
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                      <Tag size={12} className="text-blue-500" /> Service Name
                    </label>
                    <input aria-label="e.g. Premium AC Deep Clean"
                      type="text"
                      required
                      placeholder="e.g. Premium AC Deep Clean"
                      value={formData.service_name}
                      onChange={(e) => {
                        const name = e.target.value;
                        const slug = name.toLowerCase().replace(/ /g, '-').replace(/[^\w-]+/g, '');
                        setFormData({ ...formData, service_name: name, slug: (service && service.slug) ? formData.slug : slug });

                      }}
                      className="w-full px-4 py-3 bg-white border border-gray-100 rounded-2xl text-xs font-bold text-gray-700 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                      <Tag size={12} className="text-blue-500" /> Slug
                    </label>
                    <input aria-label="e.g. premium-ac-deep-clean"
                      type="text"
                      required
                      placeholder="e.g. premium-ac-deep-clean"
                      value={formData.slug}
                      onChange={(e) => setFormData({ ...formData, slug: e.target.value.toLowerCase().replace(/ /g, '-') })}
                      className="w-full px-4 py-3 bg-white border border-gray-100 rounded-2xl text-xs font-bold text-gray-700 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all"
                    />
                  </div>
                </div>


                <div className="grid grid-cols-2 gap-4">
                    {/* Price */}
                    <div className="space-y-1">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                        <DollarSign size={12} className="text-blue-500" /> Base Price (₹)
                    </label>
                    <input aria-label="499"
                        type="number"
                        required
                        placeholder="499"
                        value={formData.base_price}
                        onChange={(e) => setFormData({ ...formData, base_price: e.target.value })}
                        className="w-full px-4 py-3 bg-white border border-gray-100 rounded-2xl text-xs font-bold text-gray-700 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all"
                    />
                    </div>

                    {/* Duration */}
                    <div className="space-y-1">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                        <Clock size={12} className="text-blue-500" /> Duration (Mins)
                    </label>
                    <input aria-label="60"
                        type="number"
                        required
                        placeholder="60"
                        value={formData.duration}
                        onChange={(e) => setFormData({ ...formData, duration: e.target.value })}
                        className="w-full px-4 py-3 bg-white border border-gray-100 rounded-2xl text-xs font-bold text-gray-700 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all"
                    />
                    </div>
                </div>

                {/* Description */}
                <DescriptionField
                  scope="service"
                  value={formData.description}
                  onChange={(next) => setFormData({ ...formData, description: next })}
                />

                {/* Existing services keep their applicability even when the category toggle changes. */}
                {(category?.requiresGenderSelection || service) && (
                  <div className="space-y-2">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                      <Users size={12} className="text-blue-500" /> Applicable For
                    </label>
                    <div className="flex gap-2">
                      {GENDER_APPLICABILITIES.map(g => (
                        <button
                          key={g}
                          type="button"
                          aria-pressed={formData.genderApplicability === g}
                          onClick={() => {
                            applicabilityChosen.current = true;
                            setFormData({ ...formData, genderApplicability: g });
                          }}
                          className={`flex-1 py-2.5 rounded-2xl text-[10px] font-black tracking-widest capitalize transition-all border ${
                            formData.genderApplicability === g
                              ? g === 'men'
                                ? 'bg-blue-600 text-white border-blue-600 shadow-md shadow-blue-200'
                                : g === 'women'
                                  ? 'bg-pink-500 text-white border-pink-500 shadow-md shadow-pink-200'
                                  : 'bg-slate-700 text-white border-slate-700'
                              : 'bg-white text-gray-500 border-gray-100 hover:border-blue-200'
                          }`}
                        >
                          {g === 'men' ? 'Men' : g === 'women' ? 'Women' : 'Unisex'}
                        </button>
                      ))}
                    </div>
                    {!formData.genderApplicability && <p role="alert" className="text-xs text-red-600">No default is configured. Choose an applicability to continue.</p>}
                  </div>
                )}

                {/* Image Upload & Management */}
                <div className="space-y-3 bg-white p-4 rounded-2xl border border-gray-100">
                  <div className="flex items-center justify-between">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest flex items-center gap-2">
                      <ImageIcon size={12} className="text-blue-500" /> Service Images
                    </label>
                    <span className="text-[9px] font-bold text-gray-400">
                      {formData.images ? formData.images.split(',').filter(s => s.trim()).length : 0} added (1st is cover)
                    </span>
                  </div>

                  {/* Upload button + URL Input */}
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={async (e) => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        try {
                          const base64 = await fileToOptimizedDataUrl(file, 1200, 1200, 0.85);
                          const current = formData.images ? formData.images.split(',').map(s => s.trim()).filter(Boolean) : [];
                          setFormData(prev => ({ ...prev, images: [...current, base64].join(', ') }));
                        } catch (err) {
                          console.error('Failed to process image:', err);
                        }
                        e.target.value = '';
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="flex items-center justify-center gap-2 px-4 py-2.5 bg-blue-50 hover:bg-blue-100 text-blue-600 rounded-xl text-xs font-bold transition-all border border-blue-100 shrink-0"
                    >
                      <Upload size={14} /> Upload from Device
                    </button>

                    <div className="flex flex-1 gap-1.5">
                      <input aria-label="Paste image URL (https://...)"
                        type="text"
                        placeholder="Paste image URL (https://...)"
                        value={urlInput}
                        onChange={(e) => setUrlInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            if (urlInput.trim()) {
                              const current = formData.images ? formData.images.split(',').map(s => s.trim()).filter(Boolean) : [];
                              setFormData(prev => ({ ...prev, images: [...current, urlInput.trim()].join(', ') }));
                              setUrlInput('');
                            }
                          }
                        }}
                        className="flex-1 px-3 py-2 bg-gray-50 border border-gray-100 rounded-xl text-xs font-medium text-gray-700 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          if (!urlInput.trim()) return;
                          const current = formData.images ? formData.images.split(',').map(s => s.trim()).filter(Boolean) : [];
                          setFormData(prev => ({ ...prev, images: [...current, urlInput.trim()].join(', ') }));
                          setUrlInput('');
                        }}
                        className="px-3 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-xl text-xs font-bold transition-all shrink-0 flex items-center gap-1"
                      >
                        <Plus size={14} /> Add
                      </button>
                    </div>
                  </div>

                  {/* Visual Gallery / Preview Strip */}
                  {formData.images && formData.images.split(',').map(s => s.trim()).filter(Boolean).length > 0 && (
                    <div className="flex gap-2.5 overflow-x-auto pt-1 pb-2 scrollbar-thin">
                      {formData.images.split(',').map(s => s.trim()).filter(Boolean).map((imgUrl, idx) => (
                        <div key={idx} className="relative w-20 h-20 rounded-xl bg-gray-100 border border-gray-200 flex-shrink-0 overflow-hidden shadow-sm group/img">
                          <img
                            src={imgUrl}
                            alt={`Preview ${idx + 1}`}
                            className="w-full h-full object-cover"
                            onError={(e) => (e.currentTarget.style.opacity = '0.3')}
                          />
                          {idx === 0 && (
                            <span className="absolute top-1 left-1 px-1 py-0.5 bg-blue-600 text-white text-[8px] font-black uppercase rounded tracking-wider shadow">
                              Cover
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              const current = formData.images.split(',').map(s => s.trim()).filter(Boolean);
                              const updated = current.filter((_, i) => i !== idx);
                              setFormData(prev => ({ ...prev, images: updated.join(', ') }));
                            }}
                            className="absolute top-1 right-1 p-1 bg-red-600 hover:bg-red-700 text-white rounded-lg opacity-0 group-hover/img:opacity-100 transition-opacity shadow"
                            title="Remove image"
                          >
                            <X size={12} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Status */}
                <div className="space-y-1">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                    <Activity size={12} className="text-blue-500" /> Status & Features
                    </label>
                    <div className="flex gap-2">
                      <select
                        value={formData.status}
                        onChange={(e) => setFormData({ ...formData, status: e.target.value })}
                        className="flex-1 px-4 py-3 bg-white border border-gray-100 rounded-2xl text-xs font-bold text-gray-700 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all appearance-none cursor-pointer"
                      >
                        <option value="active">Active</option>
                        <option value="inactive">Inactive</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => setFormData({ ...formData, is_featured: !formData.is_featured })}
                        className={`px-4 py-3 rounded-2xl text-[9px] font-black tracking-widest transition-all ${formData.is_featured ? 'bg-amber-100 text-amber-600 border border-amber-200' : 'bg-gray-100 text-gray-400 border border-gray-200'}`}
                      >
                        FEATURED
                      </button>
                    </div>
                </div>
              </div>
            </div>

            </div>
            
            <div className="flex-shrink-0 px-8 pb-8 pt-4 bg-white border-t border-gray-50 flex gap-3">

              <button
                type="button"
                onClick={onClose}
                className="flex-1 py-4 bg-[#F1F5F9] text-gray-600 rounded-2xl text-[10px] font-black tracking-widest hover:bg-gray-200 transition-all"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex-[2] py-4 bg-blue-600 text-white rounded-2xl text-[10px] font-black tracking-widest shadow-lg shadow-blue-200 hover:scale-105 active:scale-95 transition-all flex items-center justify-center gap-2"
              >
                <Save size={14} /> {service ? 'Update Service' : 'Deploy Service'}
              </button>
            </div>
          </form>
        </motion.div>
      </div>
    </AnimatePresence>,
    document.body
  );
};

export default ServiceModal;
