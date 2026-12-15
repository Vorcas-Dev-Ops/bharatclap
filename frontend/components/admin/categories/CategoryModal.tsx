"use client";

import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { X, Layers, Save, Tag, Activity, Palette, Users, Upload, Image as ImageIcon, Trash2 } from 'lucide-react';
import CategoryIcon from '@/components/common/CategoryIcon';
import DescriptionField from '../common/DescriptionField';
import { GENDER_APPLICABILITIES, applicabilityLabel, isGenderApplicability } from '@/lib/genderApplicability';
import { fileToOptimizedDataUrl, optimizeDataUrl } from '@/utils/imageCompressor';

interface CategoryModalProps {
  isOpen: boolean;
  onClose: () => void;
  category: any | null;
  existingCategories?: any[];
  onSave: (category: any) => Promise<void> | void;
}

const CategoryModal: React.FC<CategoryModalProps> = ({ isOpen, onClose, category, existingCategories = [], onSave }) => {
  const [mounted, setMounted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [formData, setFormData] = useState({
    category_name: '',
    code: '',
    codeLocked: false,
    slug: '',
    icon: '',
    image: '',
    description: '',
    status: 'active',
    requiresGenderSelection: false,
    defaultGenderApplicability: '',
  });

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (isOpen) {
      document.body.style.overflow = 'hidden';
      setError(null);
      setIsSaving(false);
      if (category) {
        setFormData({
          category_name: category.category_name || category.name || '',
          code: category.code || '',
          codeLocked: Boolean(category.codeLocked),
          slug: category.slug || '',
          icon: category.icon || category.image || '',
          image: category.image || category.icon || '',
          description: category.description || '',
          status: category.status || 'active',
          requiresGenderSelection: category.requiresGenderSelection ?? false,
          defaultGenderApplicability: category.defaultGenderApplicability ?? '',
        });
      } else {
        setFormData({
          category_name: '',
          code: '',
          codeLocked: false,
          slug: '',
          icon: '',
          image: '',
          description: '',
          status: 'active',
          requiresGenderSelection: false,
          defaultGenderApplicability: '',
        });
      }
    } else {
      document.body.style.overflow = 'unset';
    }
    return () => {
      document.body.style.overflow = 'unset';
    };
  }, [isOpen, category]);

  const currentId = category?.id || category?._id;
  const cleanName = formData.category_name.trim().toLowerCase();
  const cleanSlug = formData.slug.trim().toLowerCase();

  const isNameDuplicate = cleanName.length > 0 && existingCategories.some((c: any) => {
    const cId = c.id || c._id;
    if (currentId && cId === currentId) return false;
    return (c.name || c.category_name || '').trim().toLowerCase() === cleanName;
  });

  const isSlugDuplicate = cleanSlug.length > 0 && existingCategories.some((c: any) => {
    const cId = c.id || c._id;
    if (currentId && cId === currentId) return false;
    return (c.slug || '').trim().toLowerCase() === cleanSlug;
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (formData.requiresGenderSelection && !isGenderApplicability(formData.defaultGenderApplicability)) {
      setError('Choose a default applicability before enabling gender selection.');
      return;
    }
    if (isNameDuplicate) {
      setError(`A category named "${formData.category_name.trim()}" already exists. Please choose a different name.`);
      return;
    }
    if (isSlugDuplicate) {
      setError(`The slug "${formData.slug.trim()}" is already in use. Please enter a unique slug.`);
      return;
    }

    setError(null);
    setIsSaving(true);

    try {
      const { codeLocked, ...payload } = formData;
      // ponytail: don't send empty code — backend validates it even when empty string
      if (!payload.code) delete (payload as any).code;

      let optimizedIcon = payload.icon;
      let optimizedImage = payload.image;
      if (optimizedIcon && optimizedIcon.startsWith('data:image/')) {
        optimizedIcon = await optimizeDataUrl(optimizedIcon, 1000, 1000, 0.85);
      }
      if (optimizedImage && optimizedImage.startsWith('data:image/')) {
        optimizedImage = await optimizeDataUrl(optimizedImage, 1000, 1000, 0.85);
      }

      await onSave({
        ...payload,
        defaultGenderApplicability: payload.defaultGenderApplicability || undefined,
        icon: optimizedIcon,
        image: optimizedImage,
        serviceCount: category ? category.serviceCount : 0,
      });
      // NOTE: do NOT call onClose() here — the parent's async onSave handler closes this modal on success
    } catch (err: any) {
      const msg = err?.response?.data?.message || err?.userMessage || err?.message || 'Failed to save category';
      setError(msg);
    } finally {
      setIsSaving(false);
    }
  };

  if (!mounted || !isOpen) return null;

  return createPortal(
    <AnimatePresence>
      <div className="fixed inset-0 z-[9990] flex items-center justify-center p-4 pointer-events-none">
        {/* Backdrop */}
        <motion.div
          key="category-modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
          className="fixed inset-0 bg-black/60 backdrop-blur-sm pointer-events-auto"
        />

        {/* Modal Content */}
        <motion.div
          key="category-modal-content"
          initial={{ opacity: 0, scale: 0.9, y: 30 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.9, y: 30 }}
          className="relative w-full max-w-xl bg-white rounded-[2.5rem] shadow-2xl overflow-hidden z-[9999] border border-white/20 pointer-events-auto max-h-[90vh] flex flex-col"

        >
          <div className="px-8 pt-6 pb-4 flex justify-between items-center flex-shrink-0 border-b border-gray-50">

            <h2 className="text-xl font-black text-gray-900 tracking-tight uppercase tracking-[0.1em]">
              {category ? 'Edit Category' : 'New Category'}
            </h2>
            <button type="button" onClick={onClose} className="p-2 hover:bg-gray-100 rounded-full transition-colors">
              <X size={20} className="text-gray-400" />
            </button>
          </div>

          <form onSubmit={handleSubmit} className="flex-1 overflow-hidden flex flex-col">
            <div className="flex-1 overflow-y-auto px-8 py-6 space-y-4 custom-scrollbar">

            {error && (
              <div className="p-4 bg-red-50 border border-red-200 rounded-2xl flex items-start gap-2.5 text-xs font-bold text-red-600 animate-in fade-in">
                <span className="text-base leading-none">⚠️</span>
                <span className="flex-1 leading-relaxed">{error}</span>
              </div>
            )}

            {/* Form Section Hub */}
            <div className="bg-[#F8FAFC] border border-gray-100 p-6 rounded-[2rem] space-y-4 relative group">
              <div className="absolute inset-0 rounded-[2rem] overflow-hidden pointer-events-none">
                <div className="absolute top-0 right-0 p-4 opacity-[0.03] group-hover:scale-110 transition-transform">
                  <Layers size={120} />
                </div>
              </div>

              <div className="space-y-4 relative z-10">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div className="space-y-1">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                      <Tag size={12} className="text-blue-500" /> Category Name
                    </label>
                    <input aria-label="e.g. Electrical Services"
                      type="text"
                      required
                      placeholder="e.g. Electrical Services"
                      value={formData.category_name}
                      onChange={(e) => {
                        const name = e.target.value;
                        const slug = name.toLowerCase().replace(/ /g, '-').replace(/[^\w-]+/g, '');
                        setFormData({ ...formData, category_name: name, slug: (category && category.slug) ? formData.slug : slug });
                        setError(null);
                      }}
                      className={`w-full px-4 py-3 bg-white border rounded-2xl text-xs font-bold text-gray-700 focus:outline-none focus:ring-4 transition-all ${
                        isNameDuplicate
                          ? 'border-amber-300 focus:ring-amber-500/10 focus:border-amber-400'
                          : 'border-gray-100 focus:ring-blue-500/10 focus:border-blue-200'
                      }`}
                    />
                    {isNameDuplicate && (
                      <p className="text-[10px] text-amber-600 font-bold ml-1 mt-1">⚠️ A category with this name already exists.</p>
                    )}
                  </div>

                  <div className="space-y-1">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                      <Tag size={12} className="text-indigo-500" /> Code (e.g. ELE)
                    </label>
                    <input aria-label="ELE"
                      type="text"
                      maxLength={5}
                      placeholder="ELE"
                      disabled={formData.codeLocked}
                      value={formData.code}
                      onChange={(e) => setFormData({ ...formData, code: e.target.value.toUpperCase().replace(/[^A-Z]/g, '') })}
                      className={`w-full px-4 py-3 border rounded-2xl text-xs font-black tracking-wider uppercase transition-all ${
                        formData.codeLocked
                          ? 'bg-gray-100 border-gray-200 text-gray-400 cursor-not-allowed'
                          : 'bg-white border-gray-100 text-indigo-600 focus:outline-none focus:ring-4 focus:ring-indigo-500/10 focus:border-indigo-200'
                      }`}
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                      <Tag size={12} className="text-blue-500" /> Slug
                    </label>
                    <input aria-label="e.g. electrical-services"
                      type="text"
                      required
                      placeholder="e.g. electrical-services"
                      value={formData.slug}
                      onChange={(e) => {
                        setFormData({ ...formData, slug: e.target.value.toLowerCase().replace(/ /g, '-') });
                        setError(null);
                      }}
                      className={`w-full px-4 py-3 bg-white border rounded-2xl text-xs font-bold text-gray-700 focus:outline-none focus:ring-4 transition-all ${
                        isSlugDuplicate
                          ? 'border-amber-300 focus:ring-amber-500/10 focus:border-amber-400'
                          : 'border-gray-100 focus:ring-blue-500/10 focus:border-blue-200'
                      }`}
                    />
                    {isSlugDuplicate && (
                      <p className="text-[10px] text-amber-600 font-bold ml-1 mt-1">⚠️ This slug is already in use.</p>
                    )}
                  </div>
                </div>


                {/* Logo / Image Upload Section */}
                <div className="space-y-3 bg-white p-4 rounded-2xl border border-gray-100">
                  <div className="flex items-center justify-between">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest flex items-center gap-2">
                      <ImageIcon size={12} className="text-blue-500" /> Category Logo / Image
                    </label>
                    {formData.image || formData.icon ? (
                      <span className="text-[9px] font-bold text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-100">
                        Image Attached
                      </span>
                    ) : (
                      <span className="text-[9px] font-bold text-gray-400">Optional</span>
                    )}
                  </div>

                  {/* Upload button + URL / Name Input */}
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
                          const base64 = await fileToOptimizedDataUrl(file, 1000, 1000, 0.85);
                          setFormData(prev => ({ ...prev, image: base64, icon: base64 }));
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
                      <input aria-label="Paste image URL (https://...) or icon name"
                        type="text"
                        placeholder="Paste image URL (https://...) or icon name"
                        value={formData.icon}
                        onChange={(e) => {
                          const val = e.target.value;
                          setFormData(prev => ({ ...prev, icon: val, image: val }));
                        }}
                        className="flex-1 px-3 py-2 bg-gray-50 border border-gray-100 rounded-xl text-xs font-medium text-gray-700 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                      />
                    </div>
                  </div>

                  {/* Image / Logo Preview Card */}
                  {(formData.image || formData.icon) && (
                    <div className="flex items-center justify-between p-2.5 bg-gray-50 rounded-xl border border-gray-100">
                      <div className="flex items-center gap-3">
                        <div className="w-12 h-12 rounded-xl overflow-hidden bg-white border border-gray-200 flex items-center justify-center shadow-sm flex-shrink-0">
                          <CategoryIcon
                            icon={formData.icon || formData.image}
                            categoryName={formData.category_name || 'Category'}
                            className="w-full h-full object-cover"
                            size={24}
                          />
                        </div>
                        <div className="text-left overflow-hidden">
                          <p className="text-xs font-bold text-gray-800 truncate">
                            {formData.category_name || 'Category Image'}
                          </p>
                          <p className="text-[10px] text-gray-400 font-mono truncate max-w-[240px]">
                            {formData.icon.startsWith('data:') ? 'Custom Upload (Base64)' : formData.icon}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setFormData(prev => ({ ...prev, icon: '', image: '' }))}
                        className="p-1.5 hover:bg-red-50 text-gray-400 hover:text-red-500 rounded-lg transition-colors"
                        title="Remove image"
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                  )}
                </div>

                {/* Status row */}
                <div className="space-y-1">
                  <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                    <Activity size={12} className="text-blue-500" /> Status
                  </label>
                  <select
                    value={formData.status}
                    onChange={(e) => setFormData({ ...formData, status: e.target.value })}
                    className="w-full px-4 py-3 bg-white border border-gray-100 rounded-2xl text-xs font-bold text-gray-700 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all appearance-none cursor-pointer"
                  >
                    <option value="active">Active</option>
                    <option value="inactive">Inactive</option>
                  </select>
                </div>

                {/* Gender Selection Toggle */}
                <div className="flex items-center justify-between p-4 bg-white border border-gray-100 rounded-2xl">
                  <div className="flex items-center gap-2">
                    <Users size={13} className="text-blue-500" />
                    <div>
                      <p className="text-[10px] font-black text-gray-700 tracking-widest">REQUIRES GENDER SELECTION</p>
                      <p className="text-[9px] text-gray-400 font-medium">Configure Men / Women / Unisex applicability</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label="Requires gender selection"
                    aria-pressed={formData.requiresGenderSelection}
                    onClick={() => setFormData({ ...formData, requiresGenderSelection: !formData.requiresGenderSelection })}
                    className={`relative w-11 h-6 flex items-center p-0.5 rounded-full transition-all duration-300 flex-shrink-0 ${
                      formData.requiresGenderSelection ? 'bg-blue-600' : 'bg-gray-200'
                    }`}
                  >
                    <div className={`w-5 h-5 bg-white rounded-full shadow-md transform transition-transform duration-300 ${
                      formData.requiresGenderSelection ? 'translate-x-5' : 'translate-x-0'
                    }`} />
                  </button>
                </div>

                {formData.requiresGenderSelection && (
                  <div className="space-y-2">
                    <label htmlFor="category-gender-default" className="text-xs font-bold text-gray-700">Default applicability</label>
                    <select
                      id="category-gender-default"
                      required
                      value={formData.defaultGenderApplicability}
                      onChange={(e) => setFormData({ ...formData, defaultGenderApplicability: e.target.value })}
                      className="w-full px-4 py-3 bg-white border border-gray-200 rounded-2xl text-xs"
                    >
                      <option value="">Select a default</option>
                      {GENDER_APPLICABILITIES.map(g => <option key={g} value={g}>{applicabilityLabel(g)}</option>)}
                    </select>
                    <p className="text-xs text-gray-500">Used for new services and catalog requests without an audience. Existing services stay unchanged.</p>
                  </div>
                )}

                {/* Description */}
                <DescriptionField
                  scope="category"
                  value={formData.description}
                  onChange={(next) => setFormData({ ...formData, description: next })}
                />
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
                disabled={isSaving || isNameDuplicate || isSlugDuplicate}
                className="flex-[2] py-4 bg-blue-600 disabled:bg-blue-300 disabled:cursor-not-allowed text-white rounded-2xl text-[10px] font-black tracking-widest shadow-lg shadow-blue-200 hover:scale-105 active:scale-95 transition-all flex items-center justify-center gap-2"
              >
                <Save size={14} /> {isSaving ? 'Saving...' : category ? 'Update Category' : 'Save Category'}
              </button>
            </div>
          </form>
        </motion.div>
      </div>
    </AnimatePresence>,
    document.body
  );
};

export default CategoryModal;
