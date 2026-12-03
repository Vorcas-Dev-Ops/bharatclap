"use client";

import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import {
  X, Layers, Save, Tag, Activity, Palette, DollarSign,
  Clock, ImageIcon, ShieldCheck, Package, Plus, ChevronDown, ChevronUp, Trash2, Upload,
  Hourglass, ListChecks, Sparkles, Info
} from 'lucide-react';
import { apiClient } from '@/config/api';
import { entityId, accessoryName } from '@/utils/entity';
import { fileToOptimizedDataUrl, optimizeDataUrl } from '@/utils/imageCompressor';
import DescriptionField from '../common/DescriptionField';

// ─── Types ────────────────────────────────────────────────────────────────────

interface Variant { name: string; price: string; duration: string; }
interface PkgForm { name: string; base_price: string; duration: string; variants: Variant[]; }

type PricingModel = 'fixed_package' | 'time_block';
interface Choice { id?: string; label: string; price_delta: string; extra_minutes: string; }
interface OptionGroup { id?: string; name: string; required: boolean; choices: Choice[]; }
interface AddonRef { accessory_id: string; name: string; price: string | number; extra_minutes: string; enabled: boolean; }

interface SubServiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  subService: any | null;
  service: any;
  onSave: (subService: any) => void;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const emptyVariant = (): Variant => ({ name: '', price: '', duration: '' });
const emptyPackage = (): PkgForm => ({ name: '', base_price: '', duration: '', variants: [] });
const emptyChoice = (): Choice => ({ label: '', price_delta: '', extra_minutes: '' });
const emptyOptionGroup = (): OptionGroup => ({ name: '', required: true, choices: [emptyChoice(), emptyChoice()] });
const num = (v: any, fallback = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const pkgColors = [
  'from-violet-500 to-purple-600',
  'from-amber-500 to-orange-500',
  'from-emerald-500 to-teal-600',
  'from-rose-500 to-pink-600',
  'from-sky-500 to-blue-600',
];

// ─── Component ────────────────────────────────────────────────────────────────

const SubServiceModal: React.FC<SubServiceModalProps> = ({ isOpen, onClose, subService, service, onSave }) => {
  const [mounted, setMounted] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const accessoriesFetched = useRef(false);
  const [activeTab, setActiveTab] = useState<'basic' | 'packages' | 'model'>('basic');
  const [activePkgIdx, setActivePkgIdx] = useState(0);

  // ── 064 pricing-model state ──────────────────────────────────────────────
  const [pricingModel, setPricingModel] = useState<PricingModel>('fixed_package');
  const [tbConfig, setTbConfig] = useState({ rate_per_hour: '', min_minutes: '', max_minutes: '' });
  const [optionGroups, setOptionGroups] = useState<OptionGroup[]>([]);
  const [addons, setAddons] = useState<AddonRef[]>([]);
  const [availableAccessories, setAvailableAccessories] = useState<any[]>([]);
  const [accessoriesLoading, setAccessoriesLoading] = useState(false);

  const [formData, setFormData] = useState({
    subservice_name: '',
    description: '',
    service_preparations: [] as { title: string; isMandatory: boolean }[],
    image: '',
    status: 'active',
    hasPackages: false,
  });

  const [packages, setPackages] = useState<PkgForm[]>([emptyPackage()]);

  // ── Mount ──────────────────────────────────────────────────────────────────
  useEffect(() => { setMounted(true); }, []);

  // ── Populate on open ───────────────────────────────────────────────────────
  useEffect(() => {
    if (!isOpen) { document.body.style.overflow = 'unset'; return; }
    document.body.style.overflow = 'hidden';
    setActiveTab('basic');
    setActivePkgIdx(0);

    // Reset 064 model state, then hydrate from the subservice when editing.
    setPricingModel(subService?.pricing_model_type === 'time_block' ? 'time_block' : 'fixed_package');
    const cfg = subService?.pricing_config || {};
    setTbConfig({
      rate_per_hour: cfg.rate_per_hour != null ? String(cfg.rate_per_hour) : '',
      min_minutes: cfg.min_minutes != null ? String(cfg.min_minutes) : '',
      max_minutes: cfg.max_minutes != null ? String(cfg.max_minutes) : '',
    });
    setOptionGroups(((subService?.option_groups || []) as any[]).map(g => ({
      id: g.id,
      name: g.name || '',
      required: g.required !== false,
      choices: (g.choices || []).map((c: any) => ({
        id: c.id,
        label: c.label || '',
        price_delta: c.price_delta != null && Number(c.price_delta) !== 0 ? String(c.price_delta) : '',
        extra_minutes: c.extra_minutes != null && Number(c.extra_minutes) !== 0 ? String(c.extra_minutes) : '',
      })),
    })));
    setAddons(((subService?.addons || []) as any[]).map(a => ({
      accessory_id: String(a.accessory_id ?? a.id),
      name: a.name || '',
      price: a.price ?? '',
      extra_minutes: a.extra_minutes != null ? String(a.extra_minutes) : '',
      enabled: true,
    })));

    if (!accessoriesFetched.current) {
      setAccessoriesLoading(true);
      apiClient.get('/accessories')
        .then(res => {
          const list = Array.isArray(res.data) ? res.data : (res.data?.data || []);
          setAvailableAccessories(list.filter((a: any) => a.status !== 'inactive'));
          accessoriesFetched.current = true;
        })
        .catch(() => setAvailableAccessories([]))
        .finally(() => setAccessoriesLoading(false));
    }

    if (subService) {
      setFormData({
        subservice_name: subService.subservice_name || '',
        description: subService.description || '',
        service_preparations: (subService.service_preparations || []).map((p: any) => ({
          title: p.title, isMandatory: p.isMandatory ?? false,
        })),
        image: subService.image || '',
        status: subService.status || 'active',
        hasPackages: subService.hasPackages ?? false,
      });

      // If it's a package-based service, load the packages
      if (subService.hasPackages && subService.packages && subService.packages.length > 0) {
        setPackages(subService.packages.map((pkg: any) => ({
          name: pkg.name || '',
          base_price: String(pkg.base_price ?? ''),
          duration: String(pkg.duration ?? ''),
          variants: (pkg.variants || []).map((v: any) => ({
            name: v.name, price: String(v.price), duration: String(v.duration),
          })),
        })));
      } else {
        // If it's standard pricing (or legacy), seed the unified state from flat fields
        setPackages([{
          name: '', // Empty because standard pricing doesn't use names
          base_price: String(subService.base_price ?? ''),
          duration: String(subService.duration ?? ''),
          variants: (subService.variants || []).map((v: any) => ({
            name: v.name, price: String(v.price), duration: String(v.duration),
          })),
        }]);
      }
    } else {
      setFormData({ subservice_name: '', description: '', service_preparations: [], image: '', status: 'active', hasPackages: false });
      setPackages([emptyPackage()]);
    }

    return () => { document.body.style.overflow = 'unset'; };
  }, [isOpen, subService]);

  // ── Submit ─────────────────────────────────────────────────────────────────
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    // Hourly model guard — mirror the DB CHECK so admins get an inline error
    // instead of a 500 from catalog.
    if (pricingModel === 'time_block') {
      const rate = num(tbConfig.rate_per_hour);
      const min = num(tbConfig.min_minutes);
      const max = num(tbConfig.max_minutes);
      if (!(rate > 0) || !(min >= 1) || !(max >= min)) {
        setActiveTab('model');
        alert('Hourly pricing needs a rate above ₹0, a minimum of at least 1 minute, and a maximum ≥ the minimum.');
        return;
      }
    }

    let optimizedImage = formData.image;
    if (optimizedImage && optimizedImage.startsWith('data:image/')) {
      optimizedImage = await optimizeDataUrl(optimizedImage, 1000, 1000, 0.85);
    }

    const builtPackages = packages.map((pkg, idx) => ({
      name: pkg.name || (formData.hasPackages ? `Package ${idx + 1}` : 'Standard'),
      base_price: Number(pkg.base_price),
      duration: Number(pkg.duration),
      variants: pkg.variants.map(v => ({
        name: v.name, price: Number(v.price), duration: Number(v.duration),
      })),
    }));

    // Derive top-level legacy fields from first package for backward compatibility
    const firstPkg = builtPackages[0];

    onSave({
      ...formData,
      image: optimizedImage,
      service_id: entityId(service),
      // Flat fields
      base_price: firstPkg?.base_price,
      duration: firstPkg?.duration,
      variants: firstPkg?.variants ?? [],
      // Only save packages array if hasPackages is true
      packages: formData.hasPackages ? builtPackages : [],
      service_preparations: formData.service_preparations,
      hasPackages: formData.hasPackages,
      // ── 064 pricing model ──
      pricing_model_type: pricingModel,
      pricing_config: pricingModel === 'time_block'
        ? {
            rate_per_hour: num(tbConfig.rate_per_hour),
            min_minutes: num(tbConfig.min_minutes),
            max_minutes: num(tbConfig.max_minutes),
          }
        : {},
      option_groups: optionGroups
        .filter(g => g.name.trim())
        .map(g => ({
          id: g.id,
          name: g.name.trim(),
          required: g.required,
          choices: g.choices
            .filter(c => c.label.trim())
            .map(c => ({ id: c.id, label: c.label.trim(), price_delta: num(c.price_delta), extra_minutes: num(c.extra_minutes) })),
        })),
      addons: addons
        .filter(a => a.enabled)
        .map(a => ({ accessory_id: a.accessory_id, extra_minutes: num(a.extra_minutes) })),
    });
  };

  // ── Package helpers ────────────────────────────────────────────────────────
  const updatePkg = (idx: number, field: keyof PkgForm, value: any) => {
    setPackages(prev => prev.map((p, i) => i === idx ? { ...p, [field]: value } : p));
  };

  const addPackage = () => {
    setPackages(prev => [...prev, emptyPackage()]);
    setActivePkgIdx(packages.length);
  };

  const removePackage = (idx: number) => {
    if (packages.length === 1) return;
    setPackages(prev => prev.filter((_, i) => i !== idx));
    setActivePkgIdx(Math.max(0, activePkgIdx - 1));
  };

  const addVariant = (pkgIdx: number) => {
    setPackages(prev => prev.map((p, i) =>
      i === pkgIdx ? { ...p, variants: [...p.variants, emptyVariant()] } : p
    ));
  };

  const updateVariant = (pkgIdx: number, vIdx: number, field: keyof Variant, value: string) => {
    setPackages(prev => prev.map((p, i) => {
      if (i !== pkgIdx) return p;
      const vs = [...p.variants];
      vs[vIdx] = { ...vs[vIdx], [field]: value };
      return { ...p, variants: vs };
    }));
  };

  const removeVariant = (pkgIdx: number, vIdx: number) => {
    setPackages(prev => prev.map((p, i) =>
      i === pkgIdx ? { ...p, variants: p.variants.filter((_, vi) => vi !== vIdx) } : p
    ));
  };

  // ─── Preparations helpers ──────────────────────────────────────────────────
  const addPrep = () => setFormData(f => ({
    ...f, service_preparations: [...f.service_preparations, { title: '', isMandatory: false }],
  }));

  const updatePrep = (idx: number, field: 'title' | 'isMandatory', value: any) => {
    setFormData(f => {
      const updated = [...f.service_preparations];
      updated[idx] = { ...updated[idx], [field]: value };
      return { ...f, service_preparations: updated };
    });
  };

  const removePrep = (idx: number) => setFormData(f => ({
    ...f, service_preparations: f.service_preparations.filter((_, i) => i !== idx),
  }));

  // ── Pricing-model (064) helpers ──────────────────────────────────────────
  const updateTb = (field: keyof typeof tbConfig, value: string) =>
    setTbConfig(prev => ({ ...prev, [field]: value }));

  const addOptionGroup = () => setOptionGroups(g => [...g, emptyOptionGroup()]);
  const updateOptionGroup = (idx: number, field: 'name' | 'required', value: any) =>
    setOptionGroups(g => g.map((x, i) => i === idx ? { ...x, [field]: value } : x));
  const removeOptionGroup = (idx: number) => setOptionGroups(g => g.filter((_, i) => i !== idx));
  const addChoice = (idx: number) =>
    setOptionGroups(g => g.map((x, i) => i === idx ? { ...x, choices: [...x.choices, emptyChoice()] } : x));
  const updateChoice = (gIdx: number, cIdx: number, field: keyof Choice, value: string) =>
    setOptionGroups(g => g.map((grp, i) => i !== gIdx ? grp : {
      ...grp, choices: grp.choices.map((c, ci) => ci === cIdx ? { ...c, [field]: value } : c),
    }));
  const removeChoice = (gIdx: number, cIdx: number) =>
    setOptionGroups(g => g.map((grp, i) => i !== gIdx ? grp : {
      ...grp, choices: grp.choices.filter((_, ci) => ci !== cIdx),
    }));

  const addonKey = (acc: any) => entityId(acc);
  const isAddonEnabled = (acc: any) => addons.some(a => a.accessory_id === addonKey(acc));
  const toggleAddon = (acc: any) => {
    const id = addonKey(acc);
    setAddons(prev => prev.some(a => a.accessory_id === id)
      ? prev.filter(a => a.accessory_id !== id)
      : [...prev, { accessory_id: id, name: accessoryName(acc) || 'Add-on', price: acc.price ?? '', extra_minutes: '', enabled: true }]);
  };
  const setAddonMinutes = (id: string, val: string) =>
    setAddons(prev => prev.map(a => a.accessory_id === id ? { ...a, extra_minutes: val } : a));

  // ── Render ─────────────────────────────────────────────────────────────────
  if (!mounted || !isOpen) return null;

  const activePkg = packages[activePkgIdx] ?? packages[0];

  return createPortal(
    <AnimatePresence>
      <div className="fixed inset-0 z-[9990] flex items-center justify-center p-4 pointer-events-none">
        {/* Backdrop */}
        <motion.div
          key="ss-backdrop"
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          onClick={onClose}
          className="fixed inset-0 bg-black/60 backdrop-blur-sm pointer-events-auto"
        />

        {/* Modal */}
        <motion.div
          key="ss-modal"
          initial={{ opacity: 0, scale: 0.92, y: 24 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.92, y: 24 }}
          className="relative w-full max-w-2xl bg-white rounded-[1.5rem] sm:rounded-[2.5rem] shadow-2xl overflow-hidden z-[9999] border border-white/20 pointer-events-auto max-h-[92dvh] flex flex-col"
        >
          {/* Header */}
          <div className="px-5 sm:px-8 pt-5 sm:pt-6 pb-4 flex justify-between items-center flex-shrink-0 border-b border-gray-50">
            <div>
              <h2 className="text-xl font-black text-gray-900 tracking-tight uppercase tracking-[0.08em]">
                {subService ? 'Edit Sub-Service' : 'New Sub-Service'}
              </h2>
              <p className="text-[9px] font-bold text-blue-600 uppercase tracking-widest mt-0.5">
                Under {service?.service_name}
              </p>
            </div>
            <button type="button" onClick={onClose} className="p-2 hover:bg-gray-100 rounded-full transition-colors">
              <X size={20} className="text-gray-400" />
            </button>
          </div>

          {/* Tab Bar */}
          <div className="flex gap-1 px-4 sm:px-8 pt-4 flex-shrink-0 overflow-x-auto custom-scrollbar">
            {(['basic', 'packages', 'model'] as const).map(tab => (
              <button
                key={tab}
                type="button"
                onClick={() => setActiveTab(tab)}
                className={`px-3.5 sm:px-5 py-2 whitespace-nowrap rounded-xl text-[10px] font-black uppercase tracking-widest transition-all ${
                  activeTab === tab
                    ? 'bg-blue-600 text-white shadow-md shadow-blue-200'
                    : 'text-gray-400 hover:bg-gray-50'
                }`}
              >
                {tab === 'basic' ? '① Basic Info' : tab === 'packages' ? '② Pricing' : '③ Model & Add-ons'}
              </button>
            ))}
          </div>

          <form onSubmit={handleSubmit} className="flex-1 overflow-hidden flex flex-col">
            <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-5 space-y-4 custom-scrollbar">

              {/* ─── BASIC TAB ──────────────────────────────────────────── */}
              {activeTab === 'basic' && (
                <div className="bg-[#F8FAFC] border border-gray-100 p-4 sm:p-6 rounded-[1.25rem] sm:rounded-[2rem] space-y-4">

                  {/* Name */}
                  <div className="space-y-1">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                      <Tag size={12} className="text-blue-500" /> Sub-Service Name
                    </label>
                    <input aria-label="e.g. Full Home Cleaning"
                      type="text" required
                      placeholder="e.g. Full Home Cleaning"
                      value={formData.subservice_name}
                      onChange={e => setFormData(f => ({ ...f, subservice_name: e.target.value }))}
                      className="w-full px-4 py-3 bg-white border border-gray-100 rounded-2xl text-xs font-bold text-gray-700 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all"
                    />
                  </div>

                  {/* Description */}
                  <DescriptionField
                    scope="subservice"
                    value={formData.description}
                    onChange={next => setFormData(f => ({ ...f, description: next }))}
                  />

                  {/* Service Preparations */}
                  <div className="space-y-2">
                    <div className="flex justify-between items-center px-1">
                      <label className="text-[10px] font-black text-gray-400 tracking-widest flex items-center gap-2">
                        <ShieldCheck size={12} className="text-blue-500" /> What the customer should arrange
                      </label>
                      <button type="button" onClick={addPrep}
                        className="text-[8px] font-black text-blue-600 uppercase tracking-widest hover:underline">
                        + Add
                      </button>
                    </div>
                    {formData.service_preparations.map((p, idx) => (
                      <div key={idx} className="flex gap-2 items-center bg-white p-3 rounded-2xl border border-gray-50 shadow-sm group/prep">
                        <input aria-label="e.g. Power supply must be available"
                          type="text" required
                          placeholder="e.g. Power supply must be available"
                          value={p.title}
                          onChange={e => updatePrep(idx, 'title', e.target.value)}
                          className="flex-1 px-3 py-2 bg-gray-50/50 border border-transparent rounded-xl text-[10px] font-bold focus:bg-white focus:border-blue-100 transition-all"
                        />
                        <label className="flex items-center gap-1.5 cursor-pointer shrink-0">
                          <input
                            type="checkbox" checked={p.isMandatory}
                            onChange={e => updatePrep(idx, 'isMandatory', e.target.checked)}
                            className="w-3 h-3 accent-blue-600 cursor-pointer"
                          />
                          <span className="text-[8px] font-black text-gray-400 uppercase tracking-widest">Mandatory</span>
                        </label>
                        <button type="button" onClick={() => removePrep(idx)}
                          className="p-2 text-red-400 hover:bg-red-50 rounded-xl transition-colors opacity-0 group-hover/prep:opacity-100">
                          <X size={14} />
                        </button>
                      </div>
                    ))}
                  </div>

                  {/* Image Upload & Management */}
                  <div className="space-y-3 bg-white p-4 rounded-2xl border border-gray-100">
                    <div className="flex items-center justify-between">
                      <label className="text-[10px] font-black text-gray-400 tracking-widest flex items-center gap-2">
                        <ImageIcon size={12} className="text-blue-500" /> Sub-Service Image
                      </label>
                      {formData.image && (
                        <button
                          type="button"
                          onClick={() => setFormData(f => ({ ...f, image: '' }))}
                          className="text-[9px] font-bold text-red-500 hover:text-red-700"
                        >
                          Remove
                        </button>
                      )}
                    </div>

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
                            setFormData(f => ({ ...f, image: base64 }));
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

                      <input aria-label="Or paste image URL (https://...)"
                        type="text"
                        placeholder="Or paste image URL (https://...)"
                        value={formData.image}
                        onChange={e => setFormData(f => ({ ...f, image: e.target.value }))}
                        className="flex-1 px-3 py-2 bg-gray-50 border border-gray-100 rounded-xl text-xs font-medium text-gray-700 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                      />
                    </div>

                    {formData.image && (
                      <div className="relative w-24 h-24 rounded-xl bg-gray-100 border border-gray-200 overflow-hidden shadow-sm">
                        <img
                          src={formData.image}
                          alt="Preview"
                          className="w-full h-full object-cover"
                          onError={(e) => (e.currentTarget.style.opacity = '0.3')}
                        />
                        <button
                          type="button"
                          onClick={() => setFormData(f => ({ ...f, image: '' }))}
                          className="absolute top-1 right-1 p-1 bg-red-600 hover:bg-red-700 text-white rounded-lg transition shadow"
                          title="Remove image"
                        >
                          <X size={12} />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Status */}
                  <div className="space-y-1">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                      <Activity size={12} className="text-blue-500" /> Status
                    </label>
                    <select
                      value={formData.status}
                      onChange={e => setFormData(f => ({ ...f, status: e.target.value }))}
                      className="w-full px-4 py-3 bg-white border border-gray-100 rounded-2xl text-xs font-bold text-gray-700 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all"
                    >
                      <option value="active">Active</option>
                      <option value="inactive">Inactive</option>
                    </select>
                  </div>
                </div>
              )}

              {/* ─── PRICING TAB ────────────────────────────────────────── */}
              {activeTab === 'packages' && (
                <div className="space-y-4">
                  {/* Pricing Type Toggle */}
                  <div className="bg-[#F8FAFC] border border-gray-100 p-4 rounded-[1.25rem] sm:rounded-[2rem] flex flex-col gap-2">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 uppercase">
                      Pricing Type
                    </label>
                    <div className="flex flex-col sm:flex-row gap-2 sm:gap-4">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="radio"
                          name="pricingType"
                          checked={!formData.hasPackages}
                          onChange={() => {
                            setFormData(f => ({ ...f, hasPackages: false }));
                            setPackages([packages[0] || emptyPackage()]);
                            setActivePkgIdx(0);
                          }}
                          className="w-4 h-4 accent-blue-600"
                        />
                        <span className="text-xs font-bold text-gray-700">Standard Pricing</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="radio"
                          name="pricingType"
                          checked={formData.hasPackages}
                          onChange={() => {
                            setFormData(f => ({ ...f, hasPackages: true }));
                            // if they switch to packages, ensure the first one has a name
                            if (!packages[0]?.name || packages[0].name === 'Standard') {
                              updatePkg(0, 'name', 'Prime');
                            }
                          }}
                          className="w-4 h-4 accent-blue-600"
                        />
                        <span className="text-xs font-bold text-gray-700">Package-Based Pricing</span>
                      </label>
                    </div>
                  </div>

                  {/* Package Tabs (Only if hasPackages is true) */}
                  {formData.hasPackages && (
                    <div className="flex gap-2 flex-wrap">
                      {packages.map((pkg, idx) => (
                        <button
                          key={idx} type="button"
                          onClick={() => setActivePkgIdx(idx)}
                          className={`px-4 py-1.5 rounded-xl text-[9px] font-black uppercase tracking-widest transition-all border ${
                            activePkgIdx === idx
                              ? 'bg-blue-600 text-white border-blue-600 shadow-md shadow-blue-200'
                              : 'bg-white text-gray-500 border-gray-100 hover:border-blue-200'
                          }`}
                        >
                          {pkg.name || `Package ${idx + 1}`}
                        </button>
                      ))}
                      <button
                        type="button" onClick={addPackage}
                        className="px-4 py-1.5 rounded-xl text-[9px] font-black uppercase tracking-widest border border-dashed border-blue-300 text-blue-500 hover:bg-blue-50 transition-all flex items-center gap-1"
                      >
                        <Plus size={10} /> Add Package
                      </button>
                    </div>
                  )}

                  {/* Active Package Editor */}
                  {activePkg && (
                    <div className="bg-[#F8FAFC] border border-gray-100 p-4 sm:p-6 rounded-[1.25rem] sm:rounded-[2rem] space-y-4">
                      
                      {formData.hasPackages && (
                        <>
                          {/* Package header */}
                          <div className="flex justify-between items-center">
                            <div className={`text-[8px] font-black uppercase tracking-widest px-3 py-1 rounded-full text-white bg-gradient-to-r ${pkgColors[activePkgIdx % pkgColors.length]}`}>
                              Package {activePkgIdx + 1}
                            </div>
                            {packages.length > 1 && (
                              <button
                                type="button" onClick={() => removePackage(activePkgIdx)}
                                className="text-[8px] font-black text-red-400 uppercase tracking-widest hover:underline flex items-center gap-1"
                              >
                                <Trash2 size={10} /> Remove
                              </button>
                            )}
                          </div>

                          {/* Package Name */}
                          <div className="space-y-1">
                            <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                              <Package size={12} className="text-blue-500" /> Package Name
                            </label>
                            <input aria-label="e.g. Prime, Luxury, Premium"
                              type="text" required={formData.hasPackages}
                              placeholder="e.g. Prime, Luxury, Premium"
                              value={activePkg.name}
                              onChange={e => updatePkg(activePkgIdx, 'name', e.target.value)}
                              className="w-full px-4 py-3 bg-white border border-gray-100 rounded-2xl text-xs font-bold text-gray-700 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all"
                            />
                          </div>
                        </>
                      )}

                      {/* Base Price + Duration */}
                      <div className="grid grid-cols-2 gap-4">
                        <div className="space-y-1">
                          <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                            <DollarSign size={12} className="text-blue-500" /> Base Price (₹)
                          </label>
                          <input
                            type="number" required min="0"
                            value={activePkg.base_price}
                            onChange={e => updatePkg(activePkgIdx, 'base_price', e.target.value)}
                            className="w-full px-4 py-3 bg-white border border-gray-100 rounded-2xl text-xs font-bold text-gray-700 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 flex items-center gap-2">
                            <Clock size={12} className="text-blue-500" /> Duration (Mins)
                          </label>
                          <input
                            type="number" required min="1"
                            value={activePkg.duration}
                            onChange={e => updatePkg(activePkgIdx, 'duration', e.target.value)}
                            className="w-full px-4 py-3 bg-white border border-gray-100 rounded-2xl text-xs font-bold text-gray-700 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all"
                          />
                        </div>
                      </div>

                      {/* Variants */}
                      <div className="space-y-2">
                        <div className="flex justify-between items-center px-1">
                          <label className="text-[10px] font-black text-gray-400 tracking-widest flex items-center gap-2">
                            <Palette size={12} className="text-blue-500" /> Variants (e.g. 1 BHK, 2 BHK)
                          </label>
                          <button
                            type="button" onClick={() => addVariant(activePkgIdx)}
                            className="text-[8px] font-black text-blue-600 uppercase tracking-widest hover:underline"
                          >
                            + Add Variant
                          </button>
                        </div>

                        {activePkg.variants.length === 0 && (
                          <p className="text-[9px] text-gray-400 text-center py-3 font-bold">
                            No variants — customers will see the base price only.
                          </p>
                        )}

                        <div className="space-y-2">
                          {activePkg.variants.map((v, vIdx) => (
                            <div key={vIdx} className="flex gap-2 items-start bg-white p-3 rounded-2xl border border-gray-50 shadow-sm relative group/variant">
                              <div className="flex-1 space-y-2">
                                <input aria-label="Variant name (e.g. 2 BHK)"
                                  type="text"
                                  placeholder="Variant name (e.g. 2 BHK)"
                                  value={v.name}
                                  onChange={e => updateVariant(activePkgIdx, vIdx, 'name', e.target.value)}
                                  className="w-full px-3 py-2 bg-gray-50/50 border border-transparent rounded-xl text-[10px] font-bold focus:bg-white focus:border-blue-100 transition-all"
                                />
                                <div className="flex gap-2">
                                  <input aria-label="Price (₹)"
                                    type="number" placeholder="Price (₹)" min="0"
                                    value={v.price}
                                    onChange={e => updateVariant(activePkgIdx, vIdx, 'price', e.target.value)}
                                    className="flex-1 px-3 py-2 bg-gray-50/50 border border-transparent rounded-xl text-[10px] font-bold focus:bg-white focus:border-blue-100 transition-all"
                                  />
                                  <input aria-label="Mins"
                                    type="number" placeholder="Mins" min="1"
                                    value={v.duration}
                                    onChange={e => updateVariant(activePkgIdx, vIdx, 'duration', e.target.value)}
                                    className="flex-1 px-3 py-2 bg-gray-50/50 border border-transparent rounded-xl text-[10px] font-bold focus:bg-white focus:border-blue-100 transition-all"
                                  />
                                </div>
                              </div>
                              <button
                                type="button" onClick={() => removeVariant(activePkgIdx, vIdx)}
                                className="p-2 text-red-400 hover:bg-red-50 rounded-xl transition-colors opacity-0 group-hover/variant:opacity-100"
                              >
                                <X size={14} />
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* ─── MODEL & ADD-ONS TAB ───────────────────────────── */}
              {activeTab === 'model' && (
                <div className="space-y-4">

                  {/* Pricing model selector */}
                  <div className="bg-[#F8FAFC] border border-gray-100 p-4 sm:p-6 rounded-[1.25rem] sm:rounded-[2rem] space-y-4">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest ml-1 uppercase flex items-center gap-2">
                      <Sparkles size={12} className="text-blue-500" /> Pricing Model
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {([
                        { key: 'fixed_package' as PricingModel, icon: <Tag size={16} />, title: 'Fixed / Package', desc: 'Flat price or packages set in the Pricing tab.' },
                        { key: 'time_block' as PricingModel, icon: <Hourglass size={16} />, title: 'Hourly (Time Block)', desc: 'Charge per hour. Price is resolved server-side from the rate.' },
                      ]).map(opt => (
                        <button
                          key={opt.key}
                          type="button"
                          onClick={() => setPricingModel(opt.key)}
                          className={`text-left p-4 rounded-2xl border-2 transition-all ${
                            pricingModel === opt.key
                              ? 'border-blue-500 bg-blue-50/60 shadow-sm'
                              : 'border-gray-100 bg-white hover:border-blue-200'
                          }`}
                        >
                          <div className={`flex items-center gap-2 mb-1 ${pricingModel === opt.key ? 'text-blue-600' : 'text-gray-500'}`}>
                            {opt.icon}
                            <span className="text-xs font-black text-gray-800">{opt.title}</span>
                          </div>
                          <p className="text-[10px] text-gray-500 leading-snug">{opt.desc}</p>
                        </button>
                      ))}
                    </div>

                    {pricingModel === 'time_block' ? (
                      <div className="space-y-4 pt-1">
                        <div className="grid grid-cols-3 gap-2 sm:gap-3">
                          <div className="space-y-1">
                            <label className="text-[9px] font-black text-gray-400 tracking-widest ml-1">RATE / HOUR (₹)</label>
                            <input aria-label="e.g. 600" type="number" min="1" value={tbConfig.rate_per_hour}
                              onChange={e => updateTb('rate_per_hour', e.target.value)}
                              placeholder="e.g. 600"
                              className="w-full px-3 py-2.5 bg-white border border-gray-100 rounded-xl text-xs font-bold focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all" />
                          </div>
                          <div className="space-y-1">
                            <label className="text-[9px] font-black text-gray-400 tracking-widest ml-1">MIN (MINS)</label>
                            <input aria-label="e.g. 60" type="number" min="1" value={tbConfig.min_minutes}
                              onChange={e => updateTb('min_minutes', e.target.value)}
                              placeholder="e.g. 60"
                              className="w-full px-3 py-2.5 bg-white border border-gray-100 rounded-xl text-xs font-bold focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all" />
                          </div>
                          <div className="space-y-1">
                            <label className="text-[9px] font-black text-gray-400 tracking-widest ml-1">MAX (MINS)</label>
                            <input aria-label="e.g. 240" type="number" min="1" value={tbConfig.max_minutes}
                              onChange={e => updateTb('max_minutes', e.target.value)}
                              placeholder="e.g. 240"
                              className="w-full px-3 py-2.5 bg-white border border-gray-100 rounded-xl text-xs font-bold focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all" />
                          </div>
                        </div>
                        {(() => {
                          const rate = num(tbConfig.rate_per_hour);
                          const mn = num(tbConfig.min_minutes);
                          const mx = num(tbConfig.max_minutes);
                          const sample = Math.max(1, Math.round((mn && mx ? (mn + mx) / 2 : mn || 60)));
                          const base = rate > 0 ? Math.ceil((rate * sample) / 60) : 0;
                          const valid = rate > 0 && mn >= 1 && mx >= mn;
                          return (
                            <div className={`text-[10px] font-bold px-4 py-3 rounded-xl flex items-start gap-2 ${valid ? 'bg-blue-50 text-blue-700' : 'bg-amber-50 text-amber-700'}`}>
                              <Info size={13} className="mt-0.5 shrink-0" />
                              <span>
                                {valid
                                  ? `Preview: a ${sample}-min visit ≈ ₹${base} before options, add-ons and taxes.`
                                  : 'Enter a rate above ₹0 and min/max minutes (max ≥ min) to preview.'}
                              </span>
                            </div>
                          );
                        })()}
                      </div>
                    ) : (
                      <div className="text-[10px] font-bold px-4 py-3 rounded-xl bg-gray-50 text-gray-500 flex items-start gap-2">
                        <Info size={13} className="mt-0.5 shrink-0" />
                        <span>Customers are charged the fixed price / packages set in the Pricing tab. Option groups and add-ons below still apply.</span>
                      </div>
                    )}
                  </div>

                  {/* Option groups */}
                  <div className="bg-white border border-gray-100 p-4 sm:p-6 rounded-[1.25rem] sm:rounded-[2rem] space-y-3 shadow-sm">
                    <div className="flex justify-between items-center">
                      <label className="text-[10px] font-black text-gray-400 tracking-widest flex items-center gap-2">
                        <ListChecks size={12} className="text-blue-500" /> Option Groups
                      </label>
                      <button type="button" onClick={addOptionGroup}
                        className="text-[8px] font-black text-blue-600 uppercase tracking-widest hover:underline flex items-center gap-1">
                        <Plus size={10} /> Add Group
                      </button>
                    </div>
                    {optionGroups.length === 0 && (
                      <p className="text-[9px] text-gray-400 text-center py-3 font-bold">No option groups — customers won’t see any required choices.</p>
                    )}
                    {optionGroups.map((grp, gIdx) => (
                      <div key={gIdx} className="bg-[#F8FAFC] border border-gray-100 rounded-2xl p-4 space-y-3">
                        <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                          <input aria-label="Group name (e.g. Oil type)" type="text" placeholder="Group name (e.g. Oil type)" value={grp.name}
                            onChange={e => updateOptionGroup(gIdx, 'name', e.target.value)}
                            className="flex-1 min-w-[140px] px-3 py-2 bg-white border border-gray-100 rounded-xl text-[11px] font-bold focus:outline-none focus:border-blue-200" />
                          <label className="flex items-center gap-1.5 cursor-pointer shrink-0">
                            <input type="checkbox" checked={grp.required}
                              onChange={e => updateOptionGroup(gIdx, 'required', e.target.checked)}
                              className="w-3.5 h-3.5 accent-blue-600" />
                            <span className="text-[8px] font-black text-gray-400 uppercase tracking-widest">Required</span>
                          </label>
                          <button type="button" onClick={() => removeOptionGroup(gIdx)}
                            className="p-2 text-red-400 hover:bg-red-50 rounded-xl transition-colors">
                            <Trash2 size={13} />
                          </button>
                        </div>
                        <div className="space-y-2">
                          {grp.choices.map((c, cIdx) => (
                            <div key={cIdx} className="flex gap-2 items-center flex-wrap">
                              <input aria-label="Choice label" type="text" placeholder="Choice label" value={c.label}
                                onChange={e => updateChoice(gIdx, cIdx, 'label', e.target.value)}
                                className="flex-[2] px-3 py-2 bg-white border border-gray-100 rounded-xl text-[10px] font-bold focus:outline-none focus:border-blue-200" />
                              <div className="relative flex-1">
                                <input aria-label="+₹" type="number" placeholder="+₹" value={c.price_delta}
                                  onChange={e => updateChoice(gIdx, cIdx, 'price_delta', e.target.value)}
                                  className="w-full px-3 py-2 bg-white border border-gray-100 rounded-xl text-[10px] font-bold focus:outline-none focus:border-blue-200" />
                              </div>
                              <input aria-label="+min" type="number" placeholder="+min" value={c.extra_minutes}
                                onChange={e => updateChoice(gIdx, cIdx, 'extra_minutes', e.target.value)}
                                className="w-16 px-3 py-2 bg-white border border-gray-100 rounded-xl text-[10px] font-bold focus:outline-none focus:border-blue-200" />
                              <button type="button" onClick={() => removeChoice(gIdx, cIdx)}
                                className="p-2 text-gray-400 hover:bg-red-50 hover:text-red-500 rounded-lg transition-colors shrink-0">
                                <X size={13} />
                              </button>
                            </div>
                          ))}
                          <button type="button" onClick={() => addChoice(gIdx)}
                            className="text-[8px] font-black text-blue-600 uppercase tracking-widest hover:underline flex items-center gap-1">
                            <Plus size={10} /> Add Choice
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Add-ons */}
                  <div className="bg-white border border-gray-100 p-4 sm:p-6 rounded-[1.25rem] sm:rounded-[2rem] space-y-3 shadow-sm">
                    <label className="text-[10px] font-black text-gray-400 tracking-widest flex items-center gap-2">
                      <Package size={12} className="text-blue-500" /> Add-ons (from Accessories)
                    </label>
                    {accessoriesLoading ? (
                      <p className="text-[10px] text-gray-400 font-bold py-2 text-center">Loading add-ons…</p>
                    ) : availableAccessories.length === 0 ? (
                      <p className="text-[9px] text-gray-400 text-center py-3 font-bold">No active accessories found. Add them under Admin → Accessories to reference them here.</p>
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {availableAccessories.map(acc => {
                          const enabled = isAddonEnabled(acc);
                          const id = addonKey(acc);
                          return (
                            <div key={id} className={`flex items-center gap-3 p-3 rounded-2xl border transition-all flex-wrap ${enabled ? 'border-blue-200 bg-blue-50/50' : 'border-gray-100 bg-white'}`}>
                              <label className="flex items-center gap-2 cursor-pointer flex-1 min-w-0">
                                <input type="checkbox" checked={enabled}
                                  onChange={() => toggleAddon(acc)}
                                  className="w-4 h-4 accent-blue-600 shrink-0" />
                                <div className="min-w-0">
                                  <p className="text-[11px] font-black text-gray-800 truncate capitalize">{accessoryName(acc)}</p>
                                  <p className="text-[9px] text-gray-500">₹{num(acc.price)}</p>
                                </div>
                              </label>
                              {enabled && (
                                <div className="flex items-center gap-1 shrink-0">
                                  <input aria-label="+min" type="number" min="0" placeholder="+min" value={addons.find(a => a.accessory_id === id)?.extra_minutes ?? ''}
                                    onChange={e => setAddonMinutes(id, e.target.value)}
                                    className="w-16 px-2 py-1.5 bg-white border border-blue-100 rounded-lg text-[10px] font-bold focus:outline-none" />
                                  <span className="text-[8px] font-black text-gray-400 uppercase">extra</span>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="flex-shrink-0 px-4 sm:px-8 pb-5 sm:pb-8 pt-4 bg-white border-t border-gray-100 flex gap-3">
              {activeTab === 'basic' ? (
                <>
                  <button type="button" onClick={onClose}
                    className="flex-1 py-4 bg-[#F1F5F9] text-gray-600 rounded-2xl text-[10px] font-black tracking-widest uppercase hover:bg-gray-200">
                    Cancel
                  </button>
                  <button type="button" onClick={() => setActiveTab('packages')}
                    className="flex-[2] py-4 bg-blue-600 text-white rounded-2xl text-[10px] font-black tracking-widest uppercase shadow-lg shadow-blue-200 hover:scale-105 transition-all">
                    Next → Pricing
                  </button>
                </>
              ) : activeTab === 'packages' ? (
                <>
                  <button type="button" onClick={() => setActiveTab('basic')}
                    className="flex-1 py-4 bg-[#F1F5F9] text-gray-600 rounded-2xl text-[10px] font-black tracking-widest uppercase hover:bg-gray-200">
                    ← Back
                  </button>
                  <button type="button" onClick={() => setActiveTab('model')}
                    className="flex-[2] py-4 bg-blue-600 text-white rounded-2xl text-[10px] font-black tracking-widest uppercase shadow-lg shadow-blue-200 hover:scale-105 transition-all">
                    Next → Model & Add-ons
                  </button>
                </>
              ) : (
                <>
                  <button type="button" onClick={() => setActiveTab('packages')}
                    className="flex-1 py-4 bg-[#F1F5F9] text-gray-600 rounded-2xl text-[10px] font-black tracking-widest uppercase hover:bg-gray-200">
                    ← Back
                  </button>
                  <button type="submit"
                    className="flex-[2] py-4 bg-blue-600 text-white rounded-2xl text-[10px] font-black tracking-widest uppercase shadow-lg shadow-blue-200 hover:scale-105 transition-all flex items-center justify-center gap-2">
                    <Save size={14} /> {subService ? 'Update' : 'Create'} Sub-Service
                  </button>
                </>
              )}
            </div>
          </form>
        </motion.div>
      </div>
    </AnimatePresence>,
    document.body
  );
};

export default SubServiceModal;
