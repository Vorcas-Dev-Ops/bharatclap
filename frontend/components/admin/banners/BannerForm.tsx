"use client";

import React, { useState, useRef, useCallback } from "react";
import Input from "../common/Input";
import Button from "../common/Button";
import {
  CheckCircle2,
  Upload,
  X,
  Image as ImageIcon,
  Calendar,
  Clock,
  Layers,
  Users,
  MapPin,
  Info,
  AlertTriangle,
  Palette,
  Smartphone,
  Globe,
  Sparkles,
  ArrowRight,
  Layout,
  Tag,
  Sliders,
  Move,
  ZoomIn,
  AlignLeft,
  AlignCenter,
  AlignRight,
  Maximize2,
  RefreshCw,
  ChevronUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Square,
  Circle,
  Bold,
  Type,
  Minus,
  Plus,
} from "lucide-react";

interface BannerFormProps {
  initialData?: any;
  onSubmit: (data: any) => void;
  onCancel: () => void;
  existingCount?: number;
}

export const TEMPLATE_OPTIONS = [
  {
    value: "split",
    label: "Split Card",
    badge: "Default",
    description: "Text Left (58%), Image Right (42%). Universal layout across all apps.",
    icon: "🔲",
  },
  {
    value: "full_background",
    label: "Full Background Image",
    badge: "Edge-to-Edge",
    description: "Edge-to-edge photography with readable tinted overlay & text.",
    icon: "🖼️",
  },
  {
    value: "image_left",
    label: "Image Left / Media Hero",
    badge: "Visual First",
    description: "Product/Service image on Left (42%), Text + CTA on Right (58%).",
    icon: "◀️",
  },
  {
    value: "centered_promo",
    label: "Centered Headline & Promo",
    badge: "Callout",
    description: "Centered promotional badge, headline, subtitle, and CTA button.",
    icon: "🎯",
  },
  {
    value: "highlight_deal",
    label: "Price / Deal Highlight",
    badge: "Discount",
    description: "Prominent discount tag (e.g., 'Starting ₹499') with action button.",
    icon: "🏷️",
  },
];

export const PRESET_COLORS = [
  { label: "Brand Purple", hex: "#5E2FD9" },
  { label: "Deep Indigo", hex: "#1D2B83" },
  { label: "Royal Blue", hex: "#2563EB" },
  { label: "Teal", hex: "#0D9488" },
  { label: "Emerald Green", hex: "#059669" },
  { label: "Amber Sunset", hex: "#D97706" },
  { label: "Crimson Red", hex: "#DC2626" },
  { label: "Midnight Slate", hex: "#0F172A" },
];

export const PLACEMENT_OPTIONS = [
  { value: "homepage_top", label: "Customer App — Top Carousel / Header", group: "Customer App" },
  { value: "homepage_after_hero", label: "Website — After Hero Section", group: "Website" },
  { value: "homepage_after_categories", label: "Website — After Categories / Featured Offers", group: "Website" },
  { value: "homepage_after_services", label: "Website — After Services / Trust", group: "Website" },
  { value: "homepage_bottom", label: "Website — Bottom before Footer", group: "Website" },
  { value: "homepage_section_men-salon-massage", label: "Home Section — Top of Men Salon & Massage", group: "Home Sections" },
  { value: "homepage_section_women-salon-massage", label: "Home Section — Top of Women Salon & Massage", group: "Home Sections" },
  { value: "homepage_section_electrician", label: "Home Section — Top of Electrician", group: "Home Sections" },
  { value: "services_page", label: "Services Listing Page", group: "Other Pages" },
  { value: "provider_dashboard", label: "Partner App / Provider Dashboard", group: "Partner App" },
];

// ponytail: image specs derived from actual Flutter app rendering containers
// Customer App: SizedBox height=165, image height=155, split layout 58%/42%, BoxFit.contain
// Partner App: SizedBox height=150, card width=300, text-only (will support images after this change)
const IMAGE_SPECS = {
  recommended: { width: 900, height: 450 },
  aspectRatio: "2:1",
  aspectRatioValue: 2,
  aspectRatioTolerance: 0.3, // allows ~3:2 through ~5:2
  minWidth: 400,
  minHeight: 200,
  maxFileSizeMB: 2,
  maxFileSizeBytes: 2 * 1024 * 1024,
  supportedFormats: ["image/jpeg", "image/jpg", "image/png", "image/webp"],
  supportedLabels: "JPG • JPEG • PNG • WEBP",
  recommendedFormat: "WEBP",
};

interface ImageMeta {
  width: number;
  height: number;
  aspectRatio: string;
  fileSizeBytes: number;
  fileSizeLabel: string;
  format: string;
  formatLabel: string;
  errors: string[];
  warnings: string[];
  valid: boolean;
}

function getImageMeta(file: File): Promise<ImageMeta> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      const ratio = w / h;
      const errors: string[] = [];
      const warnings: string[] = [];

      // Format check
      const format = file.type || "unknown";
      const formatLabel = format.replace("image/", "").toUpperCase();
      if (!IMAGE_SPECS.supportedFormats.includes(format.toLowerCase())) {
        errors.push(`Unsupported format: ${formatLabel}. Use ${IMAGE_SPECS.supportedLabels}.`);
      }

      // File size check
      if (file.size > IMAGE_SPECS.maxFileSizeBytes) {
        errors.push(`File size ${formatBytes(file.size)} exceeds maximum ${IMAGE_SPECS.maxFileSizeMB} MB.`);
      }

      // Minimum dimensions
      if (w < IMAGE_SPECS.minWidth || h < IMAGE_SPECS.minHeight) {
        errors.push(`Dimensions ${w} × ${h} px are below minimum ${IMAGE_SPECS.minWidth} × ${IMAGE_SPECS.minHeight} px.`);
      }

      // Aspect ratio tolerance check
      if (Math.abs(ratio - IMAGE_SPECS.aspectRatioValue) > IMAGE_SPECS.aspectRatioTolerance) {
        warnings.push(`Aspect ratio ${simplifyRatio(w, h)} differs from recommended ${IMAGE_SPECS.aspectRatio}. Image may not display optimally.`);
      }

      // Dimension recommendation
      if (w < IMAGE_SPECS.recommended.width || h < IMAGE_SPECS.recommended.height) {
        warnings.push(`Recommended: ${IMAGE_SPECS.recommended.width} × ${IMAGE_SPECS.recommended.height} px for best quality.`);
      }

      URL.revokeObjectURL(url);
      resolve({
        width: w,
        height: h,
        aspectRatio: simplifyRatio(w, h),
        fileSizeBytes: file.size,
        fileSizeLabel: formatBytes(file.size),
        format,
        formatLabel,
        errors,
        warnings,
        valid: errors.length === 0,
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({
        width: 0, height: 0, aspectRatio: "?",
        fileSizeBytes: file.size, fileSizeLabel: formatBytes(file.size),
        format: file.type || "unknown", formatLabel: (file.type || "unknown").replace("image/", "").toUpperCase(),
        errors: ["Could not read image dimensions. File may be corrupt."],
        warnings: [], valid: false,
      });
    };
    img.src = url;
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

function simplifyRatio(w: number, h: number): string {
  if (!w || !h) return "?";
  const d = gcd(w, h);
  const rw = w / d;
  const rh = h / d;
  // Simplify large ratios for readability
  if (rw > 20 || rh > 20) {
    const ratio = w / h;
    if (Math.abs(ratio - 2) < 0.15) return "2:1";
    if (Math.abs(ratio - 1.5) < 0.15) return "3:2";
    if (Math.abs(ratio - 1.33) < 0.15) return "4:3";
    if (Math.abs(ratio - 1.78) < 0.15) return "16:9";
    return `${ratio.toFixed(1)}:1`;
  }
  return `${rw}:${rh}`;
}

// ponytail: fileToDataUrl without compression — we need original dimensions for validation
function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

const BannerForm: React.FC<BannerFormProps> = ({ initialData, onSubmit, onCancel, existingCount = 0 }) => {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const formatInitialDate = (dateVal?: string | Date) => {
    if (!dateVal) return "";
    try {
      const d = new Date(dateVal);
      if (isNaN(d.getTime())) return "";
      return d.toISOString().slice(0, 16);
    } catch {
      return "";
    }
  };

  const [formData, setFormData] = useState({
    title: initialData?.title || "",
    subtitle: initialData?.subtitle || "",
    image_url: initialData?.image_url || initialData?.image || "",
    redirect_type: initialData?.redirect_type || "url",
    redirect_url: initialData?.redirect_url || initialData?.link || "",
    button_text: initialData?.button_text || "",
    background_color: initialData?.background_color || initialData?.backgroundColor || "#5E2FD9",
    text_color: initialData?.text_color || initialData?.textColor || "#FFFFFF",
    template: initialData?.template_config?.template || initialData?.templateConfig?.template || "split",
    badge_text: initialData?.template_config?.badge_text || initialData?.templateConfig?.badge_text || "",
    badge_style: initialData?.template_config?.badge_style || initialData?.templateConfig?.badge_style || "pill",
    highlight_text: initialData?.template_config?.highlight_text || initialData?.templateConfig?.highlight_text || "",
    overlay_type: initialData?.template_config?.overlay?.type || initialData?.templateConfig?.overlay?.type || "dark",
    overlay_opacity: initialData?.template_config?.overlay?.opacity ?? initialData?.templateConfig?.overlay?.opacity ?? 0.45,
    // Image movement & sizing
    image_scale: initialData?.template_config?.image_scale ?? initialData?.templateConfig?.image_scale ?? 1.0,
    image_offset_x: initialData?.template_config?.image_offset_x ?? initialData?.templateConfig?.image_offset_x ?? 0,
    image_offset_y: initialData?.template_config?.image_offset_y ?? initialData?.templateConfig?.image_offset_y ?? 0,
    image_fit: initialData?.template_config?.image_fit || initialData?.templateConfig?.image_fit || "contain",
    image_position: initialData?.template_config?.image_position || initialData?.templateConfig?.image_position || "bottom_right",
    // Layout alignment
    image_side: initialData?.template_config?.image_side || initialData?.templateConfig?.image_side || (initialData?.template_config?.template === "image_left" ? "left" : "right"),
    split_ratio: initialData?.template_config?.split_ratio ?? initialData?.templateConfig?.split_ratio ?? 42,
    text_align: initialData?.template_config?.text_align || initialData?.templateConfig?.text_align || "left",
    vertical_align: initialData?.template_config?.vertical_align || initialData?.templateConfig?.vertical_align || "center",
    // Button styling, corners, placement & live offsets
    button_style: initialData?.template_config?.button_style || initialData?.templateConfig?.button_style || "pill",
    button_weight: initialData?.template_config?.button_weight || initialData?.templateConfig?.button_weight || "bold",
    button_variant: initialData?.template_config?.button_variant || initialData?.templateConfig?.button_variant || "solid",
    button_bg_color: initialData?.template_config?.button_bg_color || initialData?.templateConfig?.button_bg_color || "",
    button_text_color: initialData?.template_config?.button_text_color || initialData?.templateConfig?.button_text_color || "",
    button_border_color: initialData?.template_config?.button_border_color || initialData?.templateConfig?.button_border_color || "",
    button_position: initialData?.template_config?.button_position || initialData?.templateConfig?.button_position || "inline",
    button_offset_x: initialData?.template_config?.button_offset_x ?? initialData?.templateConfig?.button_offset_x ?? 0,
    button_offset_y: initialData?.template_config?.button_offset_y ?? initialData?.templateConfig?.button_offset_y ?? 0,
    text_offset_x: initialData?.template_config?.text_offset_x ?? initialData?.templateConfig?.text_offset_x ?? 0,
    text_offset_y: initialData?.template_config?.text_offset_y ?? initialData?.templateConfig?.text_offset_y ?? 0,
    position: initialData?.position ?? initialData?.display_order ?? (existingCount + 1),
    status: initialData?.status || "active",
    audience: initialData?.audience || initialData?.role || "both",
    placement: initialData?.placement || "homepage_after_categories",
    start_date: formatInitialDate(initialData?.start_date || initialData?.startDate),
    end_date: formatInitialDate(initialData?.end_date || initialData?.endDate),
  });

  const [imagePreview, setImagePreview] = useState<string>(
    initialData?.image_url || initialData?.image || ""
  );
  const [imageMeta, setImageMeta] = useState<ImageMeta | null>(null);
  const [showSpecInfo, setShowSpecInfo] = useState(false);
  const [previewDevice, setPreviewDevice] = useState<"mobile" | "website">("mobile");
  const [activeStudioTab, setActiveStudioTab] = useState<"button" | "text" | "image">("button");

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
  };

  const nudgeButton = (dx: number, dy: number) => {
    setFormData((prev) => ({
      ...prev,
      button_offset_x: (Number(prev.button_offset_x) || 0) + dx,
      button_offset_y: (Number(prev.button_offset_y) || 0) + dy,
    }));
  };

  const nudgeText = (dx: number, dy: number) => {
    setFormData((prev) => ({
      ...prev,
      text_offset_x: (Number(prev.text_offset_x) || 0) + dx,
      text_offset_y: (Number(prev.text_offset_y) || 0) + dy,
    }));
  };

  const nudgeImage = (dx: number, dy: number) => {
    setFormData((prev) => ({
      ...prev,
      image_offset_x: (Number(prev.image_offset_x) || 0) + dx,
      image_offset_y: (Number(prev.image_offset_y) || 0) + dy,
    }));
  };

  const zoomImage = (delta: number) => {
    setFormData((prev) => ({
      ...prev,
      image_scale: Math.max(0.5, Math.min(2.5, Number(((Number(prev.image_scale) || 1) + delta).toFixed(2)))),
    }));
  };

  const handleFileUpload = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      // Validate before processing
      const meta = await getImageMeta(file);
      setImageMeta(meta);

      // Read the raw data URL for preview
      const dataUrl = await fileToDataUrl(file);
      setImagePreview(dataUrl);
      setFormData((prev) => ({ ...prev, image_url: dataUrl }));
    } catch (err: any) {
      console.error("Failed to process banner image:", err);
      alert("Failed to process the uploaded image. Please try another file.");
    } finally {
      e.target.value = "";
    }
  }, []);

  const handlePositionPreset = (type: "first" | "specific" | "last") => {
    if (type === "first") {
      setFormData((prev) => ({ ...prev, position: 1 }));
    } else if (type === "last") {
      setFormData((prev) => ({ ...prev, position: Math.max(existingCount + 1, 99) }));
    }
  };

  // ponytail: block submission if image has hard errors (not warnings)
  const imageHasErrors = imageMeta !== null && !imageMeta.valid;
  const isEditingWithExistingImage = !!initialData && imagePreview && !imageMeta; // Editing with unchanged image

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!imagePreview && !formData.image_url) {
      alert("Please upload a banner image or provide an image URL.");
      return;
    }
    if (imageHasErrors) {
      alert("Please fix image validation errors before saving.");
      return;
    }

    const templateConfig = {
      template: formData.template || "split",
      badge_text: formData.badge_text ? formData.badge_text.trim() : null,
      badge_style: formData.badge_style || "pill",
      highlight_text: formData.highlight_text ? formData.highlight_text.trim() : null,
      overlay: formData.template === "full_background" ? {
        type: formData.overlay_type || "dark",
        opacity: Number(formData.overlay_opacity),
      } : { type: "none", opacity: 0 },
      image_scale: Number(formData.image_scale) || 1.0,
      image_offset_x: Number(formData.image_offset_x) || 0,
      image_offset_y: Number(formData.image_offset_y) || 0,
      image_fit: formData.image_fit || "contain",
      image_position: formData.image_position || "bottom_right",
      image_side: formData.image_side || "right",
      split_ratio: Number(formData.split_ratio) || 42,
      text_align: formData.text_align || "left",
      vertical_align: formData.vertical_align || "center",
      button_style: formData.button_style || "pill",
      button_weight: formData.button_weight || "bold",
      button_variant: formData.button_variant || "solid",
      button_bg_color: formData.button_bg_color || null,
      button_text_color: formData.button_text_color || null,
      button_border_color: formData.button_border_color || null,
      button_position: formData.button_position || "inline",
      button_offset_x: Number(formData.button_offset_x) || 0,
      button_offset_y: Number(formData.button_offset_y) || 0,
      text_offset_x: Number(formData.text_offset_x) || 0,
      text_offset_y: Number(formData.text_offset_y) || 0,
    };

    onSubmit({
      title: formData.title,
      subtitle: formData.subtitle || null,
      image_url: imagePreview || formData.image_url,
      redirect_type: formData.redirect_type,
      redirect_url: formData.redirect_url,
      button_text: formData.button_text || null,
      background_color: formData.background_color || "#5E2FD9",
      text_color: formData.text_color || "#FFFFFF",
      template_config: templateConfig,
      placement: formData.placement,
      position: Number(formData.position) || 0,
      status: formData.status,
      audience: formData.audience,
      start_date: formData.start_date ? new Date(formData.start_date).toISOString() : null,
      end_date: formData.end_date ? new Date(formData.end_date).toISOString() : null,
    });
  };

  const getButtonRadiusClass = () => {
    switch (formData.button_style) {
      case "rectangle":
        return "rounded-xs";
      case "rounded":
        return "rounded-xl";
      case "pill":
      default:
        return "rounded-full";
    }
  };

  const getButtonWeightClass = () => {
    switch (formData.button_weight) {
      case "normal":
        return "font-medium";
      case "extrabold":
        return "font-black tracking-tight";
      case "bold":
      default:
        return "font-extrabold";
    }
  };

  const renderCtaButton = (extraClass = "") => {
    const btnLabel = formData.button_text || "Book now";
    const isOutline = formData.button_variant === "outline";
    const isGlass = formData.button_variant === "glass";
    const radiusClass = getButtonRadiusClass();
    const weightClass = getButtonWeightClass();

    const defaultBg = isOutline ? "transparent" : isGlass ? "rgba(255, 255, 255, 0.22)" : "#FFFFFF";
    const defaultText = isOutline ? (formData.text_color || "#FFFFFF") : isGlass ? (formData.text_color || "#FFFFFF") : "#0F172A";
    const defaultBorder = isOutline ? (formData.text_color || "#FFFFFF") : isGlass ? "rgba(255, 255, 255, 0.4)" : "transparent";

    const bg = formData.button_bg_color || defaultBg;
    const col = formData.button_text_color || defaultText;
    const bcol = formData.button_border_color || defaultBorder;

    return (
      <div
        onClick={(e) => {
          e.stopPropagation();
          setActiveStudioTab("button");
        }}
        style={{
          transform: `translate(${formData.button_offset_x || 0}px, ${formData.button_offset_y || 0}px)`,
          transition: "transform 100ms ease-out",
        }}
        className={`inline-block cursor-pointer select-none group relative ${
          activeStudioTab === "button" ? "ring-2 ring-blue-400 ring-offset-2 ring-offset-slate-900 rounded-lg" : ""
        }`}
        title="Click to style and nudge Button in Studio"
      >
        <span
          style={{
            backgroundColor: bg,
            color: col,
            borderColor: bcol,
            borderWidth: isOutline || isGlass || formData.button_border_color ? "1.5px" : "1px",
            borderStyle: "solid",
            backdropFilter: isGlass ? "blur(8px)" : undefined,
          }}
          className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs shadow-md ${radiusClass} ${weightClass} ${extraClass}`}
        >
          <span>{btnLabel}</span>
          <ArrowRight size={12} className="transition-transform group-hover:translate-x-0.5" />
        </span>
        {activeStudioTab === "button" && (
          <span className="absolute -top-3 -right-2 bg-blue-500 text-white text-[8px] font-black px-1 rounded uppercase tracking-tighter shadow-xs">
            Edit
          </span>
        )}
      </div>
    );
  };

  const renderLivePreviewContent = () => (
    <div className="space-y-4">
      {/* ── Live Interactive Real-Time Banner Preview Studio ──────────── */}
      <div className="p-4 sm:p-5 bg-slate-950 text-white rounded-3xl border border-slate-800 shadow-2xl space-y-3.5">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles size={14} className="text-amber-400" />
            <span className="text-xs font-black uppercase tracking-wider text-slate-100">
              Live Banner Studio
            </span>
            <span className="px-2 py-0.5 rounded-full text-[9px] font-extrabold bg-blue-500/20 text-blue-300 border border-blue-500/30">
              {formData.template.toUpperCase()}
            </span>
          </div>

          {/* Toggle preview device */}
          <div className="flex items-center bg-slate-900 p-0.5 rounded-xl border border-slate-800">
            <button
              type="button"
              onClick={() => setPreviewDevice("mobile")}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-bold flex items-center gap-1 transition-all cursor-pointer ${
                previewDevice === "mobile"
                  ? "bg-blue-600 text-white shadow-sm"
                  : "text-slate-400 hover:text-white"
              }`}
            >
              <Smartphone size={11} /> Mobile App
            </button>
            <button
              type="button"
              onClick={() => setPreviewDevice("website")}
              className={`px-2.5 py-1 rounded-lg text-[10px] font-bold flex items-center gap-1 transition-all cursor-pointer ${
                previewDevice === "website"
                  ? "bg-blue-600 text-white shadow-sm"
                  : "text-slate-400 hover:text-white"
              }`}
            >
              <Globe size={11} /> Website
            </button>
          </div>
        </div>

        {/* ── Preview Frame: Mobile Device ────────────────────────────── */}
        {previewDevice === "mobile" ? (
          <div
            style={{
              backgroundColor: formData.background_color || "#5E2FD9",
              minHeight: "155px",
            }}
            className="rounded-2xl p-4 sm:p-5 relative overflow-hidden transition-all duration-300 shadow-xl flex items-center"
          >
            {/* Background Image for Full Background Template */}
            {formData.template === "full_background" && imagePreview && (
              <img
                src={imagePreview}
                alt="Banner Background"
                className="absolute inset-0 w-full h-full pointer-events-none transition-transform duration-100 ease-out"
                style={{
                  objectFit: (formData.image_fit as any) || "cover",
                  objectPosition: (formData.image_position || "center").replace(/_/g, " "),
                  transform: `translate(${formData.image_offset_x || 0}px, ${formData.image_offset_y || 0}px) scale(${formData.image_scale || 1})`,
                  transformOrigin: "center center",
                }}
              />
            )}

            {/* Overlay if full_background */}
            {formData.template === "full_background" && (
              <div
                style={{
                  backgroundColor:
                    formData.overlay_type === "dark"
                      ? `rgba(0,0,0,${formData.overlay_opacity})`
                      : formData.overlay_type === "light"
                      ? `rgba(255,255,255,${formData.overlay_opacity})`
                      : "rgba(0,0,0,0.35)",
                  backgroundImage:
                    formData.overlay_type === "gradient"
                      ? `linear-gradient(to right, rgba(0,0,0,${Number(formData.overlay_opacity) + 0.25}), rgba(0,0,0,0.1))`
                      : undefined,
                }}
                className="absolute inset-0 pointer-events-none z-10"
              />
            )}

            {/* Template 1: SPLIT */}
            {formData.template === "split" && (
              <div
                className={`w-full flex items-center justify-between z-10 gap-3 ${
                  formData.image_side === "left" ? "flex-row-reverse" : "flex-row"
                }`}
                style={{
                  alignItems:
                    formData.vertical_align === "top"
                      ? "flex-start"
                      : formData.vertical_align === "bottom"
                      ? "flex-end"
                      : "center",
                  minHeight: "140px",
                }}
              >
                <div
                  onClick={() => setActiveStudioTab("text")}
                  className={`space-y-1.5 flex flex-col cursor-pointer transition-all ${
                    activeStudioTab === "text" ? "ring-1 ring-amber-400/70 rounded-xl p-1 bg-white/5" : ""
                  }`}
                  style={{
                    flex: `0 0 ${100 - Number(formData.split_ratio || 42)}%`,
                    maxWidth: `${100 - Number(formData.split_ratio || 42)}%`,
                    alignItems:
                      formData.text_align === "center"
                        ? "center"
                        : formData.text_align === "right"
                        ? "flex-end"
                        : "flex-start",
                    textAlign: formData.text_align as any,
                    paddingRight: formData.image_side === "left" ? "0" : "0.75rem",
                    paddingLeft: formData.image_side === "left" ? "0.75rem" : "0",
                    transform: `translate(${formData.text_offset_x || 0}px, ${formData.text_offset_y || 0}px)`,
                    transition: "transform 100ms ease-out",
                  }}
                  title="Click to nudge text in Studio"
                >
                  {formData.badge_text && (
                    <span
                      style={{ color: formData.text_color }}
                      className={`inline-block px-2 py-0.5 text-[9px] font-extrabold uppercase bg-white/20 border border-white/25 ${
                        formData.badge_style === "rounded" ? "rounded-md" : "rounded-full"
                      }`}
                    >
                      {formData.badge_text}
                    </span>
                  )}
                  <p style={{ color: formData.text_color }} className="text-xs font-semibold opacity-95 truncate w-full">
                    {formData.title || "Banner Tag / Headline"}
                  </p>
                  <h4 style={{ color: formData.text_color }} className="text-sm sm:text-base font-extrabold leading-snug line-clamp-2">
                    {formData.subtitle || "Promotional subtitle text appears here"}
                  </h4>
                  <div className="pt-1">
                    {renderCtaButton()}
                  </div>
                </div>

                <div
                  onClick={() => setActiveStudioTab("image")}
                  className={`relative flex items-center justify-center shrink-0 overflow-hidden rounded-2xl cursor-pointer ${
                    activeStudioTab === "image" ? "ring-2 ring-emerald-400 ring-offset-2 ring-offset-slate-950" : ""
                  }`}
                  style={{
                    flex: `0 0 ${Number(formData.split_ratio || 42)}%`,
                    maxWidth: `${Number(formData.split_ratio || 42)}%`,
                    height: "130px",
                  }}
                  title="Click to move/zoom image in Studio"
                >
                  <div className="absolute inset-0 rounded-3xl bg-white/10 blur-xs" />
                  {imagePreview ? (
                    <img
                      src={imagePreview}
                      alt="Banner"
                      className="relative z-10 drop-shadow-md transition-transform duration-100 ease-out"
                      style={{
                        width: "100%",
                        height: "100%",
                        objectFit: (formData.image_fit as any) || "contain",
                        objectPosition: (formData.image_position || "bottom_right").replace(/_/g, " "),
                        transform: `translate(${formData.image_offset_x || 0}px, ${formData.image_offset_y || 0}px) scale(${formData.image_scale || 1})`,
                        transformOrigin: "center center",
                      }}
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center text-white/50 border border-white/20 rounded-2xl border-dashed">
                      <ImageIcon size={22} /><span className="text-[9px] mt-1 font-semibold">Image</span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Template 2: FULL_BACKGROUND */}
            {formData.template === "full_background" && (
              <div
                className="w-full z-20 space-y-2 py-2 flex flex-col"
                style={{
                  alignItems:
                    formData.text_align === "center"
                      ? "center"
                      : formData.text_align === "right"
                      ? "flex-end"
                      : "flex-start",
                  textAlign: formData.text_align as any,
                  justifyContent:
                    formData.vertical_align === "top"
                      ? "flex-start"
                      : formData.vertical_align === "bottom"
                      ? "flex-end"
                      : "center",
                  minHeight: "140px",
                }}
              >
                <div
                  onClick={() => setActiveStudioTab("text")}
                  className={`cursor-pointer transition-all ${
                    activeStudioTab === "text" ? "ring-1 ring-amber-400/70 rounded-xl p-1 bg-white/5" : ""
                  }`}
                  style={{
                    transform: `translate(${formData.text_offset_x || 0}px, ${formData.text_offset_y || 0}px)`,
                    transition: "transform 100ms ease-out",
                  }}
                  title="Click to nudge text in Studio"
                >
                  {formData.badge_text && (
                    <span
                      style={{ color: formData.text_color }}
                      className={`inline-block px-2.5 py-0.5 text-[9px] font-black uppercase tracking-wider bg-white/20 backdrop-blur-md border border-white/30 mb-1 ${
                        formData.badge_style === "rounded" ? "rounded-md" : "rounded-full"
                      }`}
                    >
                      {formData.badge_text}
                    </span>
                  )}
                  <h3 style={{ color: formData.text_color }} className="text-lg sm:text-xl font-black drop-shadow-sm leading-tight max-w-sm">
                    {formData.title || "Full Background Banner"}
                  </h3>

                  {/* Middle button placement */}
                  {formData.button_position === "middle" && (
                    <div className="my-2">
                      {renderCtaButton()}
                    </div>
                  )}

                  <p style={{ color: formData.text_color }} className="text-xs opacity-90 line-clamp-2 max-w-md drop-shadow-xs">
                    {formData.subtitle || "Edge-to-edge photography creates an engaging and cinematic experience."}
                  </p>
                </div>

                {/* Inline or Bottom button placement */}
                {formData.button_position === "bottom" ? (
                  <div className="mt-auto pt-2">
                    {renderCtaButton()}
                  </div>
                ) : formData.button_position !== "middle" ? (
                  <div className="pt-1">
                    {renderCtaButton()}
                  </div>
                ) : null}
              </div>
            )}

            {/* Template 3: IMAGE_LEFT */}
            {formData.template === "image_left" && (
              <div
                className={`w-full flex items-center justify-between z-10 gap-3 ${
                  formData.image_side === "right" ? "flex-row-reverse" : "flex-row"
                }`}
                style={{
                  alignItems:
                    formData.vertical_align === "top"
                      ? "flex-start"
                      : formData.vertical_align === "bottom"
                      ? "flex-end"
                      : "center",
                  minHeight: "140px",
                }}
              >
                <div
                  onClick={() => setActiveStudioTab("image")}
                  className={`relative flex items-center justify-center shrink-0 overflow-hidden rounded-2xl cursor-pointer ${
                    activeStudioTab === "image" ? "ring-2 ring-emerald-400 ring-offset-2 ring-offset-slate-950" : ""
                  }`}
                  style={{
                    flex: `0 0 ${Number(formData.split_ratio || 42)}%`,
                    maxWidth: `${Number(formData.split_ratio || 42)}%`,
                    height: "130px",
                  }}
                  title="Click to move/zoom image in Studio"
                >
                  <div className="absolute inset-0 rounded-3xl bg-white/10 blur-xs" />
                  {imagePreview ? (
                    <img
                      src={imagePreview}
                      alt="Banner"
                      className="relative z-10 drop-shadow-md transition-transform duration-100 ease-out"
                      style={{
                        width: "100%",
                        height: "100%",
                        objectFit: (formData.image_fit as any) || "contain",
                        objectPosition: (formData.image_position || "center").replace(/_/g, " "),
                        transform: `translate(${formData.image_offset_x || 0}px, ${formData.image_offset_y || 0}px) scale(${formData.image_scale || 1})`,
                        transformOrigin: "center center",
                      }}
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center text-white/50 border border-white/20 rounded-2xl border-dashed">
                      <ImageIcon size={22} /><span className="text-[9px] mt-1 font-semibold">Image</span>
                    </div>
                  )}
                </div>

                <div
                  onClick={() => setActiveStudioTab("text")}
                  className={`space-y-1.5 flex flex-col cursor-pointer transition-all ${
                    activeStudioTab === "text" ? "ring-1 ring-amber-400/70 rounded-xl p-1 bg-white/5" : ""
                  }`}
                  style={{
                    flex: `0 0 ${100 - Number(formData.split_ratio || 42)}%`,
                    maxWidth: `${100 - Number(formData.split_ratio || 42)}%`,
                    alignItems:
                      formData.text_align === "center"
                        ? "center"
                        : formData.text_align === "right"
                        ? "flex-end"
                        : "flex-start",
                    textAlign: formData.text_align as any,
                    transform: `translate(${formData.text_offset_x || 0}px, ${formData.text_offset_y || 0}px)`,
                    transition: "transform 100ms ease-out",
                  }}
                  title="Click to nudge text in Studio"
                >
                  {formData.badge_text && (
                    <span
                      style={{ color: formData.text_color }}
                      className={`inline-block px-2 py-0.5 text-[9px] font-extrabold uppercase bg-white/20 border border-white/25 ${
                        formData.badge_style === "rounded" ? "rounded-md" : "rounded-full"
                      }`}
                    >
                      {formData.badge_text}
                    </span>
                  )}
                  <p style={{ color: formData.text_color }} className="text-xs font-semibold opacity-95 truncate w-full">
                    {formData.title || "Banner Tag / Headline"}
                  </p>
                  <h4 style={{ color: formData.text_color }} className="text-sm sm:text-base font-extrabold leading-snug line-clamp-2">
                    {formData.subtitle || "Promotional subtitle text appears here"}
                  </h4>
                  <div className="pt-1">
                    {renderCtaButton()}
                  </div>
                </div>
              </div>
            )}

            {/* Template 4: CENTERED_PROMO */}
            {formData.template === "centered_promo" && (
              <div
                className="w-full text-center z-10 space-y-2 py-2 flex flex-col items-center"
                style={{
                  alignItems:
                    formData.text_align === "left"
                      ? "flex-start"
                      : formData.text_align === "right"
                      ? "flex-end"
                      : "center",
                  textAlign: formData.text_align as any || "center",
                  justifyContent:
                    formData.vertical_align === "top"
                      ? "flex-start"
                      : formData.vertical_align === "bottom"
                      ? "flex-end"
                      : "center",
                  minHeight: "140px",
                }}
              >
                {imagePreview && (
                  <div
                    onClick={() => setActiveStudioTab("image")}
                    className={`relative overflow-hidden rounded-2xl mx-auto my-1 flex items-center justify-center cursor-pointer ${
                      activeStudioTab === "image" ? "ring-2 ring-emerald-400 ring-offset-2 ring-offset-slate-950" : ""
                    }`}
                    style={{
                      width: "80px",
                      height: "70px",
                    }}
                    title="Click to move/zoom image in Studio"
                  >
                    <img
                      src={imagePreview}
                      alt="Banner"
                      className="w-full h-full transition-transform duration-100 ease-out"
                      style={{
                        objectFit: (formData.image_fit as any) || "contain",
                        objectPosition: (formData.image_position || "center").replace(/_/g, " "),
                        transform: `translate(${formData.image_offset_x || 0}px, ${formData.image_offset_y || 0}px) scale(${formData.image_scale || 1})`,
                        transformOrigin: "center center",
                      }}
                    />
                  </div>
                )}
                <div
                  onClick={() => setActiveStudioTab("text")}
                  className={`space-y-1 cursor-pointer transition-all flex flex-col items-center ${
                    activeStudioTab === "text" ? "ring-1 ring-amber-400/70 rounded-xl p-1 bg-white/5" : ""
                  }`}
                  style={{
                    transform: `translate(${formData.text_offset_x || 0}px, ${formData.text_offset_y || 0}px)`,
                    transition: "transform 100ms ease-out",
                  }}
                  title="Click to nudge text in Studio"
                >
                  {formData.badge_text && (
                    <span
                      style={{ color: formData.text_color }}
                      className={`inline-block px-3 py-0.5 text-[9px] font-black uppercase tracking-wider bg-white/20 border border-white/30 ${
                        formData.badge_style === "rounded" ? "rounded-md" : "rounded-full"
                      }`}
                    >
                      {formData.badge_text}
                    </span>
                  )}
                  <h3 style={{ color: formData.text_color }} className="text-base sm:text-lg font-black leading-tight max-w-sm">
                    {formData.title || "Centered Promotional Title"}
                  </h3>
                  <p style={{ color: formData.text_color }} className="text-xs opacity-90 max-w-sm line-clamp-2">
                    {formData.subtitle || "Prominent central announcement or special announcement for partners and customers."}
                  </p>
                </div>
                <div className="pt-1">
                  {renderCtaButton()}
                </div>
              </div>
            )}

            {/* Template 5: HIGHLIGHT_DEAL */}
            {formData.template === "highlight_deal" && (
              <div
                className={`w-full flex items-center justify-between z-10 gap-3 ${
                  formData.image_side === "left" ? "flex-row-reverse" : "flex-row"
                }`}
                style={{
                  alignItems:
                    formData.vertical_align === "top"
                      ? "flex-start"
                      : formData.vertical_align === "bottom"
                      ? "flex-end"
                      : "center",
                  minHeight: "140px",
                }}
              >
                <div
                  onClick={() => setActiveStudioTab("text")}
                  className={`space-y-1.5 flex flex-col cursor-pointer transition-all ${
                    activeStudioTab === "text" ? "ring-1 ring-amber-400/70 rounded-xl p-1 bg-white/5" : ""
                  }`}
                  style={{
                    flex: `0 0 ${100 - Number(formData.split_ratio || 42)}%`,
                    maxWidth: `${100 - Number(formData.split_ratio || 42)}%`,
                    alignItems:
                      formData.text_align === "center"
                        ? "center"
                        : formData.text_align === "right"
                        ? "flex-end"
                        : "flex-start",
                    textAlign: formData.text_align as any,
                    transform: `translate(${formData.text_offset_x || 0}px, ${formData.text_offset_y || 0}px)`,
                    transition: "transform 100ms ease-out",
                  }}
                  title="Click to nudge text in Studio"
                >
                  {formData.badge_text && (
                    <span
                      style={{ color: formData.text_color }}
                      className={`inline-block px-2 py-0.5 text-[9px] font-extrabold uppercase bg-white/20 border border-white/25 ${
                        formData.badge_style === "rounded" ? "rounded-md" : "rounded-full"
                      }`}
                    >
                      {formData.badge_text}
                    </span>
                  )}
                  <h4 style={{ color: formData.text_color }} className="text-sm sm:text-base font-black leading-snug line-clamp-2">
                    {formData.title || "Special Deal Offer"}
                  </h4>
                  <p style={{ color: formData.text_color }} className="text-xs opacity-85 line-clamp-2">
                    {formData.subtitle || "Limited time discounted pricing with verified professionals."}
                  </p>
                </div>

                <div
                  className="relative flex flex-col items-center justify-center gap-2 bg-white/15 backdrop-blur-md p-3 rounded-2xl border border-white/20 shrink-0 overflow-hidden"
                  style={{
                    flex: `0 0 ${Number(formData.split_ratio || 42)}%`,
                    maxWidth: `${Number(formData.split_ratio || 42)}%`,
                  }}
                >
                  {imagePreview && (
                    <div
                      onClick={() => setActiveStudioTab("image")}
                      className={`w-16 h-12 overflow-hidden rounded-lg flex items-center justify-center cursor-pointer ${
                        activeStudioTab === "image" ? "ring-2 ring-emerald-400" : ""
                      }`}
                      title="Click to move/zoom image in Studio"
                    >
                      <img
                        src={imagePreview}
                        alt="Banner"
                        className="w-full h-full transition-transform duration-100 ease-out"
                        style={{
                          objectFit: (formData.image_fit as any) || "contain",
                          objectPosition: (formData.image_position || "center").replace(/_/g, " "),
                          transform: `translate(${formData.image_offset_x || 0}px, ${formData.image_offset_y || 0}px) scale(${formData.image_scale || 1})`,
                          transformOrigin: "center center",
                        }}
                      />
                    </div>
                  )}
                  <div className="text-center">
                    <span className="text-[9px] uppercase tracking-wider block opacity-75" style={{ color: formData.text_color }}>
                      Best Value
                    </span>
                    <span className="text-xs sm:text-sm font-black" style={{ color: formData.text_color }}>
                      {formData.highlight_text || "Starting ₹499"}
                    </span>
                  </div>
                  <div>
                    {renderCtaButton()}
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : (
          /* ── Preview Frame: Website View ────────────────────────────── */
          <div
            style={{
              backgroundColor: formData.background_color || "#1D2B83",
              minHeight: "160px",
            }}
            className="rounded-2xl p-5 sm:p-7 relative overflow-hidden transition-all duration-300 shadow-lg flex items-center"
          >
            {/* Website full background image */}
            {formData.template === "full_background" && imagePreview && (
              <img
                src={imagePreview}
                alt="Website Banner Background"
                className="absolute inset-0 w-full h-full pointer-events-none transition-transform duration-100 ease-out"
                style={{
                  objectFit: (formData.image_fit as any) || "cover",
                  objectPosition: (formData.image_position || "center").replace(/_/g, " "),
                  transform: `translate(${formData.image_offset_x || 0}px, ${formData.image_offset_y || 0}px) scale(${formData.image_scale || 1})`,
                  transformOrigin: "center center",
                }}
              />
            )}

            {formData.template === "full_background" && (
              <div
                style={{
                  backgroundColor:
                    formData.overlay_type === "dark"
                      ? `rgba(0,0,0,${formData.overlay_opacity})`
                      : formData.overlay_type === "light"
                      ? `rgba(255,255,255,${formData.overlay_opacity})`
                      : "rgba(0,0,0,0.35)",
                  backgroundImage:
                    formData.overlay_type === "gradient"
                      ? `linear-gradient(to right, rgba(0,0,0,${Number(formData.overlay_opacity) + 0.2}), rgba(0,0,0,0.1))`
                      : undefined,
                }}
                className="absolute inset-0 pointer-events-none z-10"
              />
            )}

            <div
              className={`grid grid-cols-1 md:grid-cols-2 gap-4 items-center w-full z-10 ${
                formData.image_side === "left" ? "md:flex md:flex-row-reverse" : ""
              }`}
            >
              <div
                onClick={() => setActiveStudioTab("text")}
                className={`space-y-2 flex flex-col cursor-pointer transition-all ${
                  activeStudioTab === "text" ? "ring-1 ring-amber-400/70 rounded-xl p-1 bg-white/5" : ""
                }`}
                style={{
                  alignItems:
                    formData.text_align === "center"
                      ? "center"
                      : formData.text_align === "right"
                      ? "flex-end"
                      : "flex-start",
                  textAlign: formData.text_align as any,
                  transform: `translate(${formData.text_offset_x || 0}px, ${formData.text_offset_y || 0}px)`,
                  transition: "transform 100ms ease-out",
                }}
                title="Click to nudge text in Studio"
              >
                <span className="px-2.5 py-1 rounded-full text-[9px] font-black uppercase tracking-wider bg-white/15 border border-white/20 inline-block text-white">
                  {formData.badge_text || "Featured Offer"}
                </span>
                <h3 style={{ color: formData.text_color || "#FFFFFF" }} className="text-lg sm:text-xl font-black leading-tight">
                  {formData.title || "Website Banner Title"}
                </h3>
                <p style={{ color: formData.text_color || "#FFFFFF" }} className="text-xs opacity-85 line-clamp-2">
                  {formData.subtitle || "Website promotional banner description text."}
                </p>
                {formData.highlight_text && (
                  <div className="inline-block px-3 py-1 bg-amber-400 text-slate-900 rounded-lg text-xs font-black shadow-sm">
                    {formData.highlight_text}
                  </div>
                )}
                <div className="pt-1.5">
                  {renderCtaButton()}
                </div>
              </div>

              {formData.template !== "full_background" && (
                <div
                  onClick={() => setActiveStudioTab("image")}
                  className={`h-28 sm:h-32 rounded-xl overflow-hidden relative border border-white/15 bg-black/25 flex items-center justify-center cursor-pointer ${
                    activeStudioTab === "image" ? "ring-2 ring-emerald-400" : ""
                  }`}
                  title="Click to move/zoom image in Studio"
                >
                  {imagePreview ? (
                    <img
                      src={imagePreview}
                      alt="Banner"
                      className="w-full h-full transition-transform duration-100 ease-out"
                      style={{
                        objectFit: (formData.image_fit as any) || "contain",
                        objectPosition: (formData.image_position || "center").replace(/_/g, " "),
                        transform: `translate(${formData.image_offset_x || 0}px, ${formData.image_offset_y || 0}px) scale(${formData.image_scale || 1})`,
                        transformOrigin: "center center",
                      }}
                    />
                  ) : (
                    <div className="text-white/40 text-center">
                      <ImageIcon size={26} className="mx-auto mb-1" />
                      <span className="text-[10px] font-medium">Website Banner Image</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ── Interactive Live Screen Quick Studio ───────────────────── */}
        <div className="p-3.5 bg-slate-900/95 rounded-2xl border border-slate-800 text-xs text-white space-y-3">
          {/* Studio Tabs */}
          <div className="flex items-center justify-between border-b border-slate-800 pb-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setActiveStudioTab("button")}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                  activeStudioTab === "button"
                    ? "bg-blue-600 text-white shadow-sm"
                    : "text-slate-400 hover:text-white bg-slate-800/60"
                }`}
              >
                <Square size={12} className="rounded-xs" /> Button Studio
              </button>
              <button
                type="button"
                onClick={() => setActiveStudioTab("text")}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                  activeStudioTab === "text"
                    ? "bg-amber-600 text-white shadow-sm"
                    : "text-slate-400 hover:text-white bg-slate-800/60"
                }`}
              >
                <Type size={12} /> Move Text
              </button>
              <button
                type="button"
                onClick={() => setActiveStudioTab("image")}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                  activeStudioTab === "image"
                    ? "bg-emerald-600 text-white shadow-sm"
                    : "text-slate-400 hover:text-white bg-slate-800/60"
                }`}
              >
                <ImageIcon size={12} /> Move Image
              </button>
            </div>
            <span className="text-[10px] text-slate-400 font-mono">
              {activeStudioTab === "button"
                ? `Btn: ${formData.button_offset_x || 0}, ${formData.button_offset_y || 0}`
                : activeStudioTab === "text"
                ? `Txt: ${formData.text_offset_x || 0}, ${formData.text_offset_y || 0}`
                : `Img: ${formData.image_offset_x || 0}, ${formData.image_offset_y || 0}`}
            </span>
          </div>

          {/* TAB 1: BUTTON STUDIO */}
          {activeStudioTab === "button" && (
            <div className="space-y-3">
              {/* Live Nudge D-pad & position */}
              <div className="flex items-center justify-between gap-3 bg-slate-950/60 p-2.5 rounded-xl border border-slate-800">
                <div className="text-[11px]">
                  <span className="text-slate-400 block text-[10px] font-bold uppercase tracking-wider">Live Button Move</span>
                  <span className="text-slate-200 font-bold">Nudge button on screen:</span>
                  <span className="text-blue-400 font-mono block text-[10px]">
                    X: {formData.button_offset_x || 0}px · Y: {formData.button_offset_y || 0}px
                  </span>
                </div>

                {/* D-Pad Arrows */}
                <div className="flex items-center gap-1">
                  <div className="grid grid-cols-3 gap-1 w-24">
                    <div />
                    <button
                      type="button"
                      onClick={() => nudgeButton(0, -4)}
                      className="p-1 rounded bg-slate-800 hover:bg-blue-600 text-white flex items-center justify-center transition-colors shadow-xs"
                      title="Move Button Up 4px"
                    >
                      <ChevronUp size={14} />
                    </button>
                    <div />
                    <button
                      type="button"
                      onClick={() => nudgeButton(-4, 0)}
                      className="p-1 rounded bg-slate-800 hover:bg-blue-600 text-white flex items-center justify-center transition-colors shadow-xs"
                      title="Move Button Left 4px"
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setFormData((p) => ({ ...p, button_offset_x: 0, button_offset_y: 0 }))}
                      className="p-1 rounded bg-slate-800 hover:bg-slate-700 text-[9px] font-black text-slate-300 flex items-center justify-center transition-colors"
                      title="Reset Button Position"
                    >
                      0
                    </button>
                    <button
                      type="button"
                      onClick={() => nudgeButton(4, 0)}
                      className="p-1 rounded bg-slate-800 hover:bg-blue-600 text-white flex items-center justify-center transition-colors shadow-xs"
                      title="Move Button Right 4px"
                    >
                      <ChevronRight size={14} />
                    </button>
                    <div />
                    <button
                      type="button"
                      onClick={() => nudgeButton(0, 4)}
                      className="p-1 rounded bg-slate-800 hover:bg-blue-600 text-white flex items-center justify-center transition-colors shadow-xs"
                      title="Move Button Down 4px"
                    >
                      <ChevronDown size={14} />
                    </button>
                    <div />
                  </div>
                </div>
              </div>

              {/* Corner Radius & Font Weight */}
              <div className="grid grid-cols-2 gap-2 text-[10px]">
                <div>
                  <label className="text-slate-400 font-bold block mb-1">Corner Style</label>
                  <div className="grid grid-cols-3 gap-1">
                    {[
                      { val: "pill", label: "Pill Round" },
                      { val: "rounded", label: "Rounded" },
                      { val: "rectangle", label: "Rectangle" },
                    ].map((st) => (
                      <button
                        key={st.val}
                        type="button"
                        onClick={() => setFormData((p) => ({ ...p, button_style: st.val }))}
                        className={`py-1 px-1 text-center font-bold rounded-lg border transition-all text-[9px] ${
                          formData.button_style === st.val
                            ? "bg-blue-600 text-white border-blue-600"
                            : "bg-slate-800/80 text-slate-300 border-slate-700 hover:bg-slate-700"
                        }`}
                      >
                        {st.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="text-slate-400 font-bold block mb-1">Text Weight</label>
                  <div className="grid grid-cols-3 gap-1">
                    {[
                      { val: "normal", label: "Normal" },
                      { val: "bold", label: "Bold" },
                      { val: "extrabold", label: "Black" },
                    ].map((wt) => (
                      <button
                        key={wt.val}
                        type="button"
                        onClick={() => setFormData((p) => ({ ...p, button_weight: wt.val }))}
                        className={`py-1 px-1 text-center font-bold rounded-lg border transition-all text-[9px] ${
                          formData.button_weight === wt.val
                            ? "bg-blue-600 text-white border-blue-600"
                            : "bg-slate-800/80 text-slate-300 border-slate-700 hover:bg-slate-700"
                        }`}
                      >
                        {wt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Button Stroke / Variant & Placement */}
              <div className="grid grid-cols-2 gap-2 text-[10px]">
                <div>
                  <label className="text-slate-400 font-bold block mb-1">Stroke / Variant</label>
                  <div className="grid grid-cols-3 gap-1">
                    {[
                      { val: "solid", label: "Solid" },
                      { val: "outline", label: "Outline" },
                      { val: "glass", label: "Glass" },
                    ].map((v) => (
                      <button
                        key={v.val}
                        type="button"
                        onClick={() => setFormData((p) => ({ ...p, button_variant: v.val }))}
                        className={`py-1 px-1 text-center font-bold rounded-lg border transition-all text-[9px] ${
                          formData.button_variant === v.val
                            ? "bg-blue-600 text-white border-blue-600"
                            : "bg-slate-800/80 text-slate-300 border-slate-700 hover:bg-slate-700"
                        }`}
                      >
                        {v.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="text-slate-400 font-bold block mb-1">Card Placement</label>
                  <div className="grid grid-cols-3 gap-1">
                    {[
                      { val: "inline", label: "Inline" },
                      { val: "middle", label: "Middle" },
                      { val: "bottom", label: "Bottom" },
                    ].map((pl) => (
                      <button
                        key={pl.val}
                        type="button"
                        onClick={() => setFormData((p) => ({ ...p, button_position: pl.val }))}
                        className={`py-1 px-1 text-center font-bold rounded-lg border transition-all text-[9px] ${
                          formData.button_position === pl.val
                            ? "bg-blue-600 text-white border-blue-600"
                            : "bg-slate-800/80 text-slate-300 border-slate-700 hover:bg-slate-700"
                        }`}
                      >
                        {pl.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: MOVE TEXT */}
          {activeStudioTab === "text" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3 bg-slate-950/60 p-2.5 rounded-xl border border-slate-800">
                <div className="text-[11px]">
                  <span className="text-amber-400 block text-[10px] font-bold uppercase tracking-wider">Live Text Move</span>
                  <span className="text-slate-200 font-bold">Nudge title & subtitle on screen:</span>
                  <span className="text-amber-300 font-mono block text-[10px]">
                    X: {formData.text_offset_x || 0}px · Y: {formData.text_offset_y || 0}px
                  </span>
                </div>

                {/* D-Pad Arrows */}
                <div className="flex items-center gap-1">
                  <div className="grid grid-cols-3 gap-1 w-24">
                    <div />
                    <button
                      type="button"
                      onClick={() => nudgeText(0, -4)}
                      className="p-1 rounded bg-slate-800 hover:bg-amber-600 text-white flex items-center justify-center transition-colors shadow-xs"
                      title="Move Text Up 4px"
                    >
                      <ChevronUp size={14} />
                    </button>
                    <div />
                    <button
                      type="button"
                      onClick={() => nudgeText(-4, 0)}
                      className="p-1 rounded bg-slate-800 hover:bg-amber-600 text-white flex items-center justify-center transition-colors shadow-xs"
                      title="Move Text Left 4px"
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setFormData((p) => ({ ...p, text_offset_x: 0, text_offset_y: 0 }))}
                      className="p-1 rounded bg-slate-800 hover:bg-slate-700 text-[9px] font-black text-slate-300 flex items-center justify-center transition-colors"
                      title="Reset Text Position"
                    >
                      0
                    </button>
                    <button
                      type="button"
                      onClick={() => nudgeText(4, 0)}
                      className="p-1 rounded bg-slate-800 hover:bg-amber-600 text-white flex items-center justify-center transition-colors shadow-xs"
                      title="Move Text Right 4px"
                    >
                      <ChevronRight size={14} />
                    </button>
                    <div />
                    <button
                      type="button"
                      onClick={() => nudgeText(0, 4)}
                      className="p-1 rounded bg-slate-800 hover:bg-amber-600 text-white flex items-center justify-center transition-colors shadow-xs"
                      title="Move Text Down 4px"
                    >
                      <ChevronDown size={14} />
                    </button>
                    <div />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: MOVE IMAGE */}
          {activeStudioTab === "image" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3 bg-slate-950/60 p-2.5 rounded-xl border border-slate-800">
                <div className="text-[11px]">
                  <span className="text-emerald-400 block text-[10px] font-bold uppercase tracking-wider">Live Image Move & Zoom</span>
                  <span className="text-slate-200 font-bold">Nudge image position & scale:</span>
                  <span className="text-emerald-300 font-mono block text-[10px]">
                    X: {formData.image_offset_x || 0}px · Y: {formData.image_offset_y || 0}px · Scale: {Math.round((formData.image_scale || 1) * 100)}%
                  </span>
                </div>

                {/* D-Pad Arrows */}
                <div className="flex items-center gap-1">
                  <div className="grid grid-cols-3 gap-1 w-24">
                    <div />
                    <button
                      type="button"
                      onClick={() => nudgeImage(0, -4)}
                      className="p-1 rounded bg-slate-800 hover:bg-emerald-600 text-white flex items-center justify-center transition-colors shadow-xs"
                      title="Move Image Up 4px"
                    >
                      <ChevronUp size={14} />
                    </button>
                    <div />
                    <button
                      type="button"
                      onClick={() => nudgeImage(-4, 0)}
                      className="p-1 rounded bg-slate-800 hover:bg-emerald-600 text-white flex items-center justify-center transition-colors shadow-xs"
                      title="Move Image Left 4px"
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setFormData((p) => ({ ...p, image_offset_x: 0, image_offset_y: 0 }))}
                      className="p-1 rounded bg-slate-800 hover:bg-slate-700 text-[9px] font-black text-slate-300 flex items-center justify-center transition-colors"
                      title="Reset Image Position"
                    >
                      0
                    </button>
                    <button
                      type="button"
                      onClick={() => nudgeImage(4, 0)}
                      className="p-1 rounded bg-slate-800 hover:bg-emerald-600 text-white flex items-center justify-center transition-colors shadow-xs"
                      title="Move Image Right 4px"
                    >
                      <ChevronRight size={14} />
                    </button>
                    <div />
                    <button
                      type="button"
                      onClick={() => nudgeImage(0, 4)}
                      className="p-1 rounded bg-slate-800 hover:bg-emerald-600 text-white flex items-center justify-center transition-colors shadow-xs"
                      title="Move Image Down 4px"
                    >
                      <ChevronDown size={14} />
                    </button>
                    <div />
                  </div>
                </div>
              </div>

              {/* Quick Zoom Buttons */}
              <div className="flex items-center justify-between gap-2 text-[10px] bg-slate-800/40 p-2 rounded-xl">
                <span className="text-slate-400 font-bold">Image Zoom:</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => zoomImage(-0.1)}
                    className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-white flex items-center gap-1 font-bold text-[10px]"
                  >
                    <Minus size={11} /> -10%
                  </button>
                  <button
                    type="button"
                    onClick={() => setFormData((p) => ({ ...p, image_scale: 1.0 }))}
                    className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-blue-300 font-mono text-[10px]"
                  >
                    100%
                  </button>
                  <button
                    type="button"
                    onClick={() => zoomImage(0.1)}
                    className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-white flex items-center gap-1 font-bold text-[10px]"
                  >
                    <Plus size={11} /> +10%
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Live Parameter Inspector */}
        <div className="p-3 bg-slate-900/90 rounded-2xl border border-slate-800/80 text-[11px] space-y-1.5">
          <div className="flex items-center justify-between text-slate-400 font-bold text-[10px] uppercase tracking-wider">
            <span>Visual Parameters</span>
            <span className="text-blue-400 font-extrabold truncate max-w-[170px]">{formData.placement}</span>
          </div>
          <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-800 text-slate-300">
            <div>
              <span className="text-slate-500 text-[10px] block">Scale & Fit:</span>
              <span className="font-bold text-slate-100">{Math.round(Number(formData.image_scale || 1) * 100)}% · {formData.image_fit}</span>
            </div>
            <div>
              <span className="text-slate-500 text-[10px] block">Shift (X, Y):</span>
              <span className="font-bold text-slate-100">{formData.image_offset_x || 0}px, {formData.image_offset_y || 0}px</span>
            </div>
            <div>
              <span className="text-slate-500 text-[10px] block">Side & Split:</span>
              <span className="font-bold text-slate-100 capitalize">{formData.image_side || "right"} · {100 - (Number(formData.split_ratio) || 42)}/{Number(formData.split_ratio) || 42}</span>
            </div>
            <div>
              <span className="text-slate-500 text-[10px] block">Colors:</span>
              <span className="font-bold text-slate-100 flex items-center gap-1">
                <span className="w-2.5 h-2.5 rounded-full inline-block border border-white/20 shrink-0" style={{ backgroundColor: formData.background_color }} />
                <span className="truncate">{formData.background_color}</span>
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Sticky Action Panel */}
      <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200/90 shadow-sm space-y-2.5">
        <div className="flex items-center gap-2.5">
          <Button
            variant="outline"
            type="button"
            onClick={onCancel}
            className="w-1/3 text-xs"
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            icon={CheckCircle2}
            disabled={imageHasErrors}
            className="w-2/3 text-xs font-bold"
          >
            {initialData ? "Update Banner" : "Create Banner"}
          </Button>
        </div>

        {imageHasErrors && (
          <p className="text-[11px] text-red-600 font-bold flex items-center justify-center gap-1">
            <AlertTriangle size={12} /> Fix image errors before saving
          </p>
        )}
      </div>
    </div>
  );

  return (
    <form className="relative" onSubmit={handleSubmit}>
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-7 items-start">
        {/* ── Left Column: Form Controls (7 cols on lg) ── */}
        <div className="lg:col-span-7 space-y-5">
          {/* ── 1. Image Upload Section ───────────────────────────────────── */}
          <div>
        <div className="flex items-center justify-between mb-2">
          <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider">
            Banner Image *
          </label>
          <button
            type="button"
            onClick={() => setShowSpecInfo(!showSpecInfo)}
            className="text-blue-600 hover:text-blue-700 flex items-center gap-1 text-[11px] font-bold cursor-pointer transition-colors"
            title="Image Requirements"
          >
            <Info size={13} /> Image Requirements
          </button>
        </div>

        {/* ── Image Requirements Panel ──────────────────────────────── */}
        {showSpecInfo && (
          <div className="mb-3 p-4 bg-blue-50/60 border border-blue-200/60 rounded-2xl">
            <h4 className="text-xs font-extrabold text-blue-800 uppercase tracking-wider mb-3">Banner Image Requirements</h4>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-[11px]">
              <div>
                <span className="text-blue-500 font-bold block">Recommended dimensions</span>
                <span className="text-gray-800 font-extrabold">{IMAGE_SPECS.recommended.width} × {IMAGE_SPECS.recommended.height} px</span>
              </div>
              <div>
                <span className="text-blue-500 font-bold block">Recommended aspect ratio</span>
                <span className="text-gray-800 font-extrabold">{IMAGE_SPECS.aspectRatio}</span>
              </div>
              <div>
                <span className="text-blue-500 font-bold block">Minimum dimensions</span>
                <span className="text-gray-800 font-extrabold">{IMAGE_SPECS.minWidth} × {IMAGE_SPECS.minHeight} px</span>
              </div>
              <div>
                <span className="text-blue-500 font-bold block">Maximum file size</span>
                <span className="text-gray-800 font-extrabold">{IMAGE_SPECS.maxFileSizeMB} MB</span>
              </div>
              <div>
                <span className="text-blue-500 font-bold block">Supported formats</span>
                <span className="text-gray-800 font-extrabold">{IMAGE_SPECS.supportedLabels}</span>
              </div>
              <div>
                <span className="text-blue-500 font-bold block">Recommended format</span>
                <span className="text-gray-800 font-extrabold">{IMAGE_SPECS.recommendedFormat}</span>
              </div>
            </div>
            <p className="text-[10px] text-blue-600/70 mt-3 font-medium flex items-start gap-1.5">
              <Info size={11} className="mt-0.5 shrink-0" />
              The image is displayed using <strong>contain</strong> fit. Avoid placing important content near the edges.
            </p>
          </div>
        )}

        {imagePreview ? (
          <div className="space-y-3">
            {/* Image Preview */}
            <div className="relative rounded-2xl overflow-hidden border border-gray-200 bg-slate-900 group h-44 sm:h-52">
              <img
                src={imagePreview}
                alt="Banner preview"
                className="w-full h-full object-cover"
              />
              <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="px-3.5 py-2 bg-white text-gray-800 text-xs font-bold rounded-xl shadow-lg hover:bg-gray-100 flex items-center gap-2 cursor-pointer"
                >
                  <Upload size={14} /> Change Image
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setImagePreview("");
                    setImageMeta(null);
                    setFormData((prev) => ({ ...prev, image_url: "" }));
                  }}
                  className="px-3.5 py-2 bg-red-600 text-white text-xs font-bold rounded-xl shadow-lg hover:bg-red-700 flex items-center gap-2 cursor-pointer"
                >
                  <X size={14} /> Remove
                </button>
              </div>
            </div>

            {/* ── Validation Results ─────────────────────────────────── */}
            {imageMeta && (
              <div className={`p-3.5 rounded-2xl border text-[11px] ${
                imageMeta.valid
                  ? "bg-emerald-50/60 border-emerald-200/60"
                  : "bg-red-50/60 border-red-200/60"
              }`}>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 mb-3">
                  <div>
                    <span className="text-gray-500 font-bold block">Dimensions</span>
                    <span className="text-gray-900 font-extrabold">{imageMeta.width} × {imageMeta.height} px</span>
                  </div>
                  <div>
                    <span className="text-gray-500 font-bold block">Aspect Ratio</span>
                    <span className="text-gray-900 font-extrabold">{imageMeta.aspectRatio}</span>
                  </div>
                  <div>
                    <span className="text-gray-500 font-bold block">File Size</span>
                    <span className="text-gray-900 font-extrabold">{imageMeta.fileSizeLabel}</span>
                  </div>
                  <div>
                    <span className="text-gray-500 font-bold block">Format</span>
                    <span className="text-gray-900 font-extrabold">{imageMeta.formatLabel}</span>
                  </div>
                </div>

                {/* Validation checks */}
                <div className="space-y-1">
                  {imageMeta.errors.map((err, i) => (
                    <div key={`err-${i}`} className="flex items-start gap-1.5 text-red-700 font-bold">
                      <X size={12} className="mt-0.5 shrink-0" />
                      <span>{err}</span>
                    </div>
                  ))}
                  {imageMeta.warnings.map((warn, i) => (
                    <div key={`warn-${i}`} className="flex items-start gap-1.5 text-amber-700 font-medium">
                      <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                      <span>{warn}</span>
                    </div>
                  ))}
                  {imageMeta.valid && imageMeta.warnings.length === 0 && (
                    <div className="flex items-center gap-1.5 text-emerald-700 font-bold">
                      <CheckCircle2 size={12} /> All checks passed
                    </div>
                  )}
                  {imageMeta.valid && imageMeta.warnings.length > 0 && (
                    <div className="flex items-center gap-1.5 text-emerald-700 font-bold mt-1">
                      <CheckCircle2 size={12} /> Valid — warnings are recommendations only
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="border-2 border-dashed border-gray-200 hover:border-blue-400 rounded-2xl p-6 text-center transition-colors bg-gray-50/50">
            <div className="w-12 h-12 rounded-2xl bg-blue-50 text-blue-600 flex items-center justify-center mx-auto mb-3">
              <ImageIcon size={22} />
            </div>
            <p className="text-xs font-bold text-gray-700">Upload banner image</p>
            <p className="text-[11px] text-gray-400 mt-1">
              {IMAGE_SPECS.supportedLabels} up to {IMAGE_SPECS.maxFileSizeMB} MB · Recommended: {IMAGE_SPECS.recommended.width}×{IMAGE_SPECS.recommended.height} px
            </p>

            <div className="mt-4 flex flex-col sm:flex-row items-center justify-center gap-2 max-w-md mx-auto">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-full sm:w-auto px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-2 cursor-pointer shadow-sm"
              >
                <Upload size={14} /> Upload from Device
              </button>
              <span className="text-xs text-gray-400 font-medium">or</span>
              <input
                type="url"
                placeholder="Paste Image URL"
                value={formData.image_url}
                onChange={(e) => {
                  setFormData((prev) => ({ ...prev, image_url: e.target.value }));
                  setImagePreview(e.target.value);
                  setImageMeta(null); // Can't validate external URLs client-side
                }}
                className="w-full sm:w-auto flex-1 px-3 py-2 bg-white border border-gray-200 rounded-xl text-xs text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            </div>
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          accept=".jpg,.jpeg,.png,.webp"
          className="hidden"
          onChange={handleFileUpload}
        />
      </div>

      {/* ── 2. Content Details ────────────────────────────────────────── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Input
          label="Banner Title *"
          name="title"
          placeholder="e.g. Summer AC Servicing Fest"
          value={formData.title}
          onChange={handleChange}
          required
        />

        <Input
          label="Button CTA Text"
          name="button_text"
          placeholder="e.g. Book Now, Get 30% Off"
          value={formData.button_text}
          onChange={handleChange}
        />
      </div>

      <div>
        <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1">
          Subtitle / Description
        </label>
        <textarea
          name="subtitle"
          placeholder="e.g. Professional cleaning & servicing starting at ₹499 with 30-day warranty."
          rows={2}
          value={formData.subtitle}
          onChange={handleChange}
          className="w-full px-3.5 py-2.5 rounded-xl border border-gray-200 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none transition-all text-xs text-gray-700 font-medium resize-none"
        />
      </div>

      {/* ── 3. Target Audience & Placement Slot ──────────────────────── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1 flex items-center gap-1.5">
            <Users size={13} className="text-blue-600" /> Target Platform / App *
          </label>
          <select
            name="audience"
            value={formData.audience}
            onChange={handleChange}
            className="w-full h-11 px-3.5 rounded-xl border border-gray-200 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none transition-all bg-white text-xs font-bold text-gray-800"
          >
            <option value="both">All Platforms (Customer App, Partner App & Website)</option>
            <option value="user">Customer App (Mobile)</option>
            <option value="provider">Partner App (Mobile)</option>
            <option value="website">Website (Web Portal)</option>
          </select>
        </div>

        <div>
          <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1 flex items-center gap-1.5">
            <MapPin size={13} className="text-blue-600" /> Where Should It Appear? *
          </label>
          <select
            name="placement"
            value={formData.placement}
            onChange={handleChange}
            className="w-full h-11 px-3.5 rounded-xl border border-gray-200 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none transition-all bg-white text-xs font-bold text-gray-800"
          >
            {PLACEMENT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* ── 4. Layout Template & Content Customization ─────────────────── */}
      <div className="p-4 bg-slate-50/80 rounded-2xl border border-slate-200/80 space-y-4">
        <div className="flex items-center justify-between">
          <label className="text-xs font-bold text-gray-800 uppercase tracking-wider flex items-center gap-1.5">
            <Layout size={14} className="text-blue-600" /> Layout Template & Content Structure
          </label>
          <span className="text-[10px] text-gray-500 font-medium">Select presentation pattern</span>
        </div>

        {/* Template Selector Cards */}
        <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 gap-2">
          {TEMPLATE_OPTIONS.map((tmpl) => {
            const isSelected = formData.template === tmpl.value;
            return (
              <button
                key={tmpl.value}
                type="button"
                onClick={() => setFormData((prev) => ({ ...prev, template: tmpl.value }))}
                className={`p-3 rounded-xl border text-left transition-all cursor-pointer flex flex-col justify-between relative ${
                  isSelected
                    ? "bg-blue-50/80 border-blue-500 shadow-sm ring-2 ring-blue-500/20"
                    : "bg-white border-gray-200 hover:border-gray-300"
                }`}
              >
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <span className="text-lg">{tmpl.icon}</span>
                    <span className={`text-[9px] font-extrabold uppercase px-1.5 py-0.5 rounded-full ${
                      isSelected ? "bg-blue-600 text-white" : "bg-gray-100 text-gray-600"
                    }`}>
                      {tmpl.badge}
                    </span>
                  </div>
                  <h4 className="text-xs font-extrabold text-gray-900 leading-tight">
                    {tmpl.label}
                  </h4>
                  <p className="text-[10px] text-gray-500 mt-1 leading-snug">
                    {tmpl.description}
                  </p>
                </div>
              </button>
            );
          })}
        </div>

        {/* Dynamic Contextual Content Controls */}
        <div className="pt-2 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 border-t border-gray-200/80">
          <div>
            <label className="block text-[11px] font-bold text-gray-700 mb-1 flex items-center gap-1">
              <Tag size={12} className="text-blue-600" /> Promotional Badge / Label
            </label>
            <input
              type="text"
              name="badge_text"
              placeholder="e.g. Limited Offer, Best Value, 4.9★"
              value={formData.badge_text}
              onChange={handleChange}
              className="w-full h-9 px-3 rounded-xl border border-gray-200 bg-white text-xs font-medium text-gray-800 placeholder-gray-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none"
            />
          </div>

          <div>
            <label className="block text-[11px] font-bold text-gray-700 mb-1">
              Badge Shape & Style
            </label>
            <select
              name="badge_style"
              value={formData.badge_style}
              onChange={handleChange}
              className="w-full h-9 px-3 rounded-xl border border-gray-200 bg-white text-xs font-bold text-gray-800 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none"
            >
              <option value="pill">Pill (Fully Rounded)</option>
              <option value="rounded">Rounded Rectangle</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-bold text-gray-700 mb-1">
              Deal Highlight Tag (Price / Discount)
            </label>
            <input
              type="text"
              name="highlight_text"
              placeholder="e.g. Starting ₹499 or Flat 30% OFF"
              value={formData.highlight_text}
              onChange={handleChange}
              className="w-full h-9 px-3 rounded-xl border border-gray-200 bg-white text-xs font-bold text-blue-700 placeholder-gray-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none"
            />
          </div>

          {formData.template === "full_background" && (
            <>
              <div>
                <label className="block text-[11px] font-bold text-gray-700 mb-1">
                  Background Overlay Tone
                </label>
                <select
                  name="overlay_type"
                  value={formData.overlay_type}
                  onChange={handleChange}
                  className="w-full h-9 px-3 rounded-xl border border-gray-200 bg-white text-xs font-bold text-gray-800 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none"
                >
                  <option value="dark">Dark Tint (High Contrast for White Text)</option>
                  <option value="light">Light Tint (For Dark Text)</option>
                  <option value="gradient">Horizontal Gradient</option>
                  <option value="none">No Overlay</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-gray-700 mb-1">
                  Overlay Opacity ({Math.round(Number(formData.overlay_opacity) * 100)}%)
                </label>
                <input
                  type="range"
                  min="0.1"
                  max="0.9"
                  step="0.05"
                  name="overlay_opacity"
                  value={formData.overlay_opacity}
                  onChange={handleChange}
                  className="w-full h-9 cursor-pointer accent-blue-600"
                />
              </div>
            </>
          )}
        </div>
      </div>

      {/* ── 5. Image Size, Movement & Layout Alignment ─────────────────── */}
      <div className="p-4 bg-slate-50/80 rounded-2xl border border-slate-200/80 space-y-4">
        <div className="flex items-center justify-between">
          <label className="text-xs font-bold text-gray-800 uppercase tracking-wider flex items-center gap-1.5">
            <Maximize2 size={14} className="text-blue-600" /> Image Size, Movement & Layout Alignment
          </label>
          <span className="text-[10px] text-gray-500 font-medium">Customize image scale, position & content flow</span>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 pt-1">
          {/* 1. Image Scaling / Zoom */}
          <div className="bg-white p-3 rounded-xl border border-gray-200/80 space-y-2.5">
            <div className="flex items-center justify-between">
              <label className="text-[11px] font-bold text-gray-700 flex items-center gap-1">
                <ZoomIn size={12} className="text-blue-600" /> Image Size / Zoom
              </label>
              <span className="px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 font-extrabold text-[11px]">
                {Math.round(Number(formData.image_scale || 1) * 100)}%
              </span>
            </div>

            <input
              type="range"
              min="0.6"
              max="1.8"
              step="0.05"
              name="image_scale"
              value={formData.image_scale}
              onChange={handleChange}
              className="w-full h-8 cursor-pointer accent-blue-600"
            />

            <div className="grid grid-cols-4 gap-1 pt-1">
              {[
                { label: "80%", val: 0.8 },
                { label: "100%", val: 1.0 },
                { label: "125%", val: 1.25 },
                { label: "150%", val: 1.5 },
              ].map((preset) => (
                <button
                  key={preset.val}
                  type="button"
                  onClick={() => setFormData((prev) => ({ ...prev, image_scale: preset.val }))}
                  className={`py-1 text-[10px] font-bold rounded-lg border transition-all ${
                    Math.abs(Number(formData.image_scale) - preset.val) < 0.04
                      ? "bg-blue-600 text-white border-blue-600 shadow-xs"
                      : "bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100"
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <div className="pt-2 border-t border-gray-100">
              <label className="text-[10px] font-bold text-gray-600 block mb-1">
                Image Fit Mode
              </label>
              <div className="grid grid-cols-3 gap-1">
                {[
                  { label: "Contain", val: "contain" },
                  { label: "Cover", val: "cover" },
                  { label: "Fill", val: "fill" },
                ].map((fit) => (
                  <button
                    key={fit.val}
                    type="button"
                    onClick={() => setFormData((prev) => ({ ...prev, image_fit: fit.val }))}
                    className={`py-1 text-[10px] font-bold rounded-lg border transition-all ${
                      formData.image_fit === fit.val
                        ? "bg-blue-600 text-white border-blue-600 shadow-xs"
                        : "bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100"
                    }`}
                  >
                    {fit.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* 2. Move Image (Position & Offsets) */}
          <div className="bg-white p-3 rounded-xl border border-gray-200/80 space-y-2.5">
            <div className="flex items-center justify-between">
              <label className="text-[11px] font-bold text-gray-700 flex items-center gap-1">
                <Move size={12} className="text-blue-600" /> Move Image Position
              </label>
              <button
                type="button"
                onClick={() => setFormData((prev) => ({ ...prev, image_offset_x: 0, image_offset_y: 0 }))}
                className="text-[10px] text-gray-500 hover:text-blue-600 font-bold flex items-center gap-1"
                title="Reset position to 0,0"
              >
                <RefreshCw size={10} /> Reset (0,0)
              </button>
            </div>

            {/* Horizontal Shift */}
            <div>
              <div className="flex items-center justify-between text-[10px] text-gray-600 font-semibold mb-0.5">
                <span>Horizontal Shift (X)</span>
                <span className="font-mono">{formData.image_offset_x > 0 ? `+${formData.image_offset_x}` : formData.image_offset_x}px</span>
              </div>
              <input
                type="range"
                min="-60"
                max="60"
                step="2"
                name="image_offset_x"
                value={formData.image_offset_x}
                onChange={handleChange}
                className="w-full h-7 cursor-pointer accent-blue-600"
              />
            </div>

            {/* Vertical Shift */}
            <div>
              <div className="flex items-center justify-between text-[10px] text-gray-600 font-semibold mb-0.5">
                <span>Vertical Shift (Y)</span>
                <span className="font-mono">{formData.image_offset_y > 0 ? `+${formData.image_offset_y}` : formData.image_offset_y}px</span>
              </div>
              <input
                type="range"
                min="-60"
                max="60"
                step="2"
                name="image_offset_y"
                value={formData.image_offset_y}
                onChange={handleChange}
                className="w-full h-7 cursor-pointer accent-blue-600"
              />
            </div>

            {/* Quick Position Presets */}
            <div className="pt-1">
              <label className="text-[10px] font-bold text-gray-600 block mb-1">
                Quick Placement Anchor
              </label>
              <div className="grid grid-cols-3 gap-1">
                {[
                  { label: "Bottom Right", val: "bottom_right" },
                  { label: "Center Right", val: "center_right" },
                  { label: "Center", val: "center" },
                  { label: "Bottom Center", val: "bottom_center" },
                  { label: "Top Right", val: "top_right" },
                  { label: "Bottom Left", val: "bottom_left" },
                ].map((pos) => (
                  <button
                    key={pos.val}
                    type="button"
                    onClick={() => setFormData((prev) => ({ ...prev, image_position: pos.val }))}
                    className={`py-1 text-[9px] font-bold rounded-lg border transition-all truncate px-1 ${
                      formData.image_position === pos.val
                        ? "bg-blue-600 text-white border-blue-600 shadow-xs"
                        : "bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100"
                    }`}
                  >
                    {pos.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* 3. Layout Alignment & Proportions */}
          <div className="bg-white p-3 rounded-xl border border-gray-200/80 space-y-2.5">
            <label className="text-[11px] font-bold text-gray-700 flex items-center gap-1">
              <Sliders size={12} className="text-blue-600" /> Layout & Text Alignment
            </label>

            {/* Image Side Toggle */}
            <div>
              <label className="text-[10px] font-bold text-gray-600 block mb-1">
                Image Side
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setFormData((prev) => ({ ...prev, image_side: "right" }))}
                  className={`py-1.5 text-[10px] font-bold rounded-lg border transition-all ${
                    formData.image_side === "right"
                      ? "bg-blue-600 text-white border-blue-600 shadow-xs"
                      : "bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100"
                  }`}
                >
                  Right Side (Standard)
                </button>
                <button
                  type="button"
                  onClick={() => setFormData((prev) => ({ ...prev, image_side: "left" }))}
                  className={`py-1.5 text-[10px] font-bold rounded-lg border transition-all ${
                    formData.image_side === "left"
                      ? "bg-blue-600 text-white border-blue-600 shadow-xs"
                      : "bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100"
                  }`}
                >
                  Left Side (Image First)
                </button>
              </div>
            </div>

            {/* Content Split Ratio */}
            <div>
              <div className="flex items-center justify-between text-[10px] text-gray-600 font-semibold mb-0.5">
                <span>Text vs Image Space</span>
                <span className="font-mono text-blue-700 font-bold">{100 - Number(formData.split_ratio)}% / {formData.split_ratio}%</span>
              </div>
              <div className="grid grid-cols-4 gap-1">
                {[
                  { label: "65 / 35", val: 35 },
                  { label: "58 / 42", val: 42 },
                  { label: "50 / 50", val: 50 },
                  { label: "40 / 60", val: 60 },
                ].map((split) => (
                  <button
                    key={split.val}
                    type="button"
                    onClick={() => setFormData((prev) => ({ ...prev, split_ratio: split.val }))}
                    className={`py-1 text-[10px] font-bold rounded-lg border transition-all ${
                      Number(formData.split_ratio) === split.val
                        ? "bg-blue-600 text-white border-blue-600 shadow-xs"
                        : "bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100"
                    }`}
                  >
                    {split.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Text Alignment */}
            <div>
              <label className="text-[10px] font-bold text-gray-600 block mb-1">
                Text Align
              </label>
              <div className="grid grid-cols-3 gap-1">
                {[
                  { label: "Left", val: "left", icon: <AlignLeft size={11} /> },
                  { label: "Center", val: "center", icon: <AlignCenter size={11} /> },
                  { label: "Right", val: "right", icon: <AlignRight size={11} /> },
                ].map((align) => (
                  <button
                    key={align.val}
                    type="button"
                    onClick={() => setFormData((prev) => ({ ...prev, text_align: align.val }))}
                    className={`py-1 text-[10px] font-bold rounded-lg border transition-all flex items-center justify-center gap-1 ${
                      formData.text_align === align.val
                        ? "bg-blue-600 text-white border-blue-600 shadow-xs"
                        : "bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100"
                    }`}
                  >
                    {align.icon} {align.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Vertical Alignment */}
            <div>
              <label className="text-[10px] font-bold text-gray-600 block mb-1">
                Vertical Align
              </label>
              <div className="grid grid-cols-3 gap-1">
                {[
                  { label: "Top", val: "top" },
                  { label: "Center", val: "center" },
                  { label: "Bottom", val: "bottom" },
                ].map((vAlign) => (
                  <button
                    key={vAlign.val}
                    type="button"
                    onClick={() => setFormData((prev) => ({ ...prev, vertical_align: vAlign.val }))}
                    className={`py-1 text-[10px] font-bold rounded-lg border transition-all ${
                      formData.vertical_align === vAlign.val
                        ? "bg-blue-600 text-white border-blue-600 shadow-xs"
                        : "bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100"
                    }`}
                  >
                    {vAlign.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ── 6. Banner Color & Theme Styling ───────────────────────────── */}
      <div className="p-4 bg-slate-50/80 rounded-2xl border border-slate-200/80 space-y-3">
        <div className="flex items-center justify-between">
          <label className="text-xs font-bold text-gray-800 uppercase tracking-wider flex items-center gap-1.5">
            <Palette size={14} className="text-indigo-600" /> Banner Color & Styling
          </label>
          <span className="text-[10px] text-gray-500 font-medium">Controls background & text appearance</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {/* Background Color */}
          <div>
            <label className="block text-[11px] font-bold text-gray-700 mb-1.5">
              Banner Background Color
            </label>
            <div className="flex items-center gap-2">
              <input
                type="color"
                name="background_color"
                value={formData.background_color}
                onChange={handleChange}
                className="w-10 h-10 p-0.5 rounded-xl border border-gray-200 cursor-pointer bg-white"
                title="Pick Custom Color"
              />
              <input
                type="text"
                name="background_color"
                value={formData.background_color}
                onChange={handleChange}
                placeholder="#5E2FD9"
                maxLength={7}
                className="flex-1 h-10 px-3 rounded-xl border border-gray-200 bg-white font-mono text-xs text-gray-800 uppercase focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none"
              />
            </div>

            {/* Preset Color Swatches */}
            <div className="flex items-center gap-1.5 mt-2 flex-wrap">
              {PRESET_COLORS.map((c) => (
                <button
                  key={c.hex}
                  type="button"
                  onClick={() => setFormData((prev) => ({ ...prev, background_color: c.hex }))}
                  style={{ backgroundColor: c.hex }}
                  title={c.label}
                  className={`w-5 h-5 rounded-full border transition-transform hover:scale-110 cursor-pointer ${
                    formData.background_color.toLowerCase() === c.hex.toLowerCase()
                      ? "ring-2 ring-offset-1 ring-blue-600 scale-110 border-white"
                      : "border-black/15"
                  }`}
                />
              ))}
            </div>
          </div>

          {/* Text Color */}
          <div>
            <label className="block text-[11px] font-bold text-gray-700 mb-1.5">
              Banner Text Color
            </label>
            <div className="flex items-center gap-2">
              <input
                type="color"
                name="text_color"
                value={formData.text_color}
                onChange={handleChange}
                className="w-10 h-10 p-0.5 rounded-xl border border-gray-200 cursor-pointer bg-white"
                title="Pick Custom Text Color"
              />
              <input
                type="text"
                name="text_color"
                value={formData.text_color}
                onChange={handleChange}
                placeholder="#FFFFFF"
                maxLength={7}
                className="flex-1 h-10 px-3 rounded-xl border border-gray-200 bg-white font-mono text-xs text-gray-800 uppercase focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none"
              />
            </div>

            {/* Preset Text Colors */}
            <div className="flex items-center gap-2 mt-2">
              <button
                type="button"
                onClick={() => setFormData((prev) => ({ ...prev, text_color: "#FFFFFF" }))}
                className={`px-2.5 py-1 text-[10px] font-bold rounded-lg border transition-colors ${
                  formData.text_color.toUpperCase() === "#FFFFFF"
                    ? "bg-slate-900 text-white border-slate-900"
                    : "bg-white text-gray-700 border-gray-200 hover:bg-gray-50"
                }`}
              >
                Light Text (#FFF)
              </button>
              <button
                type="button"
                onClick={() => setFormData((prev) => ({ ...prev, text_color: "#111827" }))}
                className={`px-2.5 py-1 text-[10px] font-bold rounded-lg border transition-colors ${
                  formData.text_color.toUpperCase() === "#111827"
                    ? "bg-slate-900 text-white border-slate-900"
                    : "bg-white text-gray-700 border-gray-200 hover:bg-gray-50"
                }`}
              >
                Dark Text (#111)
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* ── 7. CTA Button Styling, Corners & Custom Placement Studio ───────────── */}
      <div className="p-4 bg-slate-50/80 rounded-2xl border border-slate-200/80 space-y-3.5">
        <div className="flex items-center justify-between">
          <label className="text-xs font-bold text-gray-800 uppercase tracking-wider flex items-center gap-1.5">
            <Square size={14} className="text-blue-600 rounded-xs" /> CTA Button Styling, Corners & Placement Studio
          </label>
          <span className="text-[10px] text-gray-500 font-medium">Custom shape, weight, stroke & position</span>
        </div>

        {/* Shape & Corner Radius */}
        <div>
          <label className="block text-[11px] font-bold text-gray-700 mb-1.5">
            Button Corner Style (Round or Rectangle)
          </label>
          <div className="grid grid-cols-3 gap-2">
            {[
              { val: "pill", label: "Pill Round", desc: "Fully rounded edges" },
              { val: "rounded", label: "Rounded Rectangle", desc: "10-12px modern curve" },
              { val: "rectangle", label: "Sharp Rectangle", desc: "2-4px sleek corners" },
            ].map((st) => (
              <button
                key={st.val}
                type="button"
                onClick={() => setFormData((p) => ({ ...p, button_style: st.val }))}
                className={`p-2.5 rounded-xl border text-left transition-all ${
                  formData.button_style === st.val
                    ? "bg-blue-50 border-blue-600 text-blue-900 ring-2 ring-blue-500/20"
                    : "bg-white border-gray-200 text-gray-700 hover:bg-gray-50"
                }`}
              >
                <span className="text-xs font-bold block">{st.label}</span>
                <span className="text-[10px] text-gray-500">{st.desc}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Font Weight & Button Variant */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-[11px] font-bold text-gray-700 mb-1.5 flex items-center gap-1">
              <Bold size={12} className="text-blue-600" /> Text Weight / Boldness
            </label>
            <div className="grid grid-cols-3 gap-1.5">
              {[
                { val: "normal", label: "Normal" },
                { val: "bold", label: "Bold" },
                { val: "extrabold", label: "Extra Bold" },
              ].map((wt) => (
                <button
                  key={wt.val}
                  type="button"
                  onClick={() => setFormData((p) => ({ ...p, button_weight: wt.val }))}
                  className={`py-2 text-xs font-bold rounded-xl border transition-all ${
                    formData.button_weight === wt.val
                      ? "bg-blue-600 text-white border-blue-600 shadow-xs"
                      : "bg-white text-gray-700 border-gray-200 hover:bg-gray-50"
                  }`}
                >
                  {wt.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-bold text-gray-700 mb-1.5">
              Button Style / Stroke
            </label>
            <div className="grid grid-cols-3 gap-1.5">
              {[
                { val: "solid", label: "Solid Fill" },
                { val: "outline", label: "Outline Stroke" },
                { val: "glass", label: "Glass Frosted" },
              ].map((v) => (
                <button
                  key={v.val}
                  type="button"
                  onClick={() => setFormData((p) => ({ ...p, button_variant: v.val }))}
                  className={`py-2 text-xs font-bold rounded-xl border transition-all ${
                    formData.button_variant === v.val
                      ? "bg-blue-600 text-white border-blue-600 shadow-xs"
                      : "bg-white text-gray-700 border-gray-200 hover:bg-gray-50"
                  }`}
                >
                  {v.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Placement within Banner Card */}
        <div>
          <label className="block text-[11px] font-bold text-gray-700 mb-1.5">
            Card Placement Anchor (Bottom, Middle, or Inline)
          </label>
          <div className="grid grid-cols-3 gap-2">
            {[
              { val: "inline", label: "Inline (Standard)", desc: "Directly under subtitle" },
              { val: "middle", label: "Middle", desc: "Between title & subtitle" },
              { val: "bottom", label: "Bottom Pinned", desc: "Pinned to bottom of banner" },
            ].map((pl) => (
              <button
                key={pl.val}
                type="button"
                onClick={() => setFormData((p) => ({ ...p, button_position: pl.val }))}
                className={`p-2 rounded-xl border text-left transition-all ${
                  formData.button_position === pl.val
                    ? "bg-blue-50 border-blue-600 text-blue-900 ring-2 ring-blue-500/20"
                    : "bg-white border-gray-200 text-gray-700 hover:bg-gray-50"
                }`}
              >
                <span className="text-xs font-bold block">{pl.label}</span>
                <span className="text-[10px] text-gray-500">{pl.desc}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Button Custom Colors */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-gray-200">
          <div>
            <label className="block text-[11px] font-bold text-gray-700 mb-1.5">
              Button Fill Color (Leave blank for default)
            </label>
            <div className="flex items-center gap-2">
              <input
                type="color"
                name="button_bg_color"
                value={formData.button_bg_color || "#FFFFFF"}
                onChange={handleChange}
                className="w-10 h-10 p-0.5 rounded-xl border border-gray-200 cursor-pointer bg-white"
                title="Pick Button Fill Color"
              />
              <input
                type="text"
                name="button_bg_color"
                value={formData.button_bg_color}
                onChange={handleChange}
                placeholder="Auto (#FFFFFF)"
                maxLength={7}
                className="flex-1 h-10 px-3 rounded-xl border border-gray-200 bg-white font-mono text-xs text-gray-800 uppercase focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none"
              />
              {formData.button_bg_color && (
                <button
                  type="button"
                  onClick={() => setFormData((p) => ({ ...p, button_bg_color: "" }))}
                  className="px-2 py-1 text-[10px] text-gray-500 hover:text-gray-800 border rounded-lg"
                >
                  Reset
                </button>
              )}
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-bold text-gray-700 mb-1.5">
              Button Text Color (Leave blank for default)
            </label>
            <div className="flex items-center gap-2">
              <input
                type="color"
                name="button_text_color"
                value={formData.button_text_color || "#0F172A"}
                onChange={handleChange}
                className="w-10 h-10 p-0.5 rounded-xl border border-gray-200 cursor-pointer bg-white"
                title="Pick Button Text Color"
              />
              <input
                type="text"
                name="button_text_color"
                value={formData.button_text_color}
                onChange={handleChange}
                placeholder="Auto (#0F172A)"
                maxLength={7}
                className="flex-1 h-10 px-3 rounded-xl border border-gray-200 bg-white font-mono text-xs text-gray-800 uppercase focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none"
              />
              {formData.button_text_color && (
                <button
                  type="button"
                  onClick={() => setFormData((p) => ({ ...p, button_text_color: "" }))}
                  className="px-2 py-1 text-[10px] text-gray-500 hover:text-gray-800 border rounded-lg"
                >
                  Reset
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Precise Live Offsets for Button and Text */}
        <div className="pt-2 border-t border-gray-200 grid grid-cols-1 sm:grid-cols-2 gap-3 text-[11px]">
          <div>
            <div className="flex items-center justify-between font-bold text-gray-700 mb-1">
              <span>Button Horizontal Shift (X)</span>
              <span className="font-mono text-blue-700">{formData.button_offset_x || 0}px</span>
            </div>
            <input
              type="range"
              min="-80"
              max="80"
              step="2"
              name="button_offset_x"
              value={formData.button_offset_x || 0}
              onChange={handleChange}
              className="w-full h-7 cursor-pointer accent-blue-600"
            />
          </div>

          <div>
            <div className="flex items-center justify-between font-bold text-gray-700 mb-1">
              <span>Button Vertical Shift (Y)</span>
              <span className="font-mono text-blue-700">{formData.button_offset_y || 0}px</span>
            </div>
            <input
              type="range"
              min="-60"
              max="60"
              step="2"
              name="button_offset_y"
              value={formData.button_offset_y || 0}
              onChange={handleChange}
              className="w-full h-7 cursor-pointer accent-blue-600"
            />
          </div>

          <div>
            <div className="flex items-center justify-between font-bold text-gray-700 mb-1">
              <span>Text Horizontal Shift (X)</span>
              <span className="font-mono text-amber-700">{formData.text_offset_x || 0}px</span>
            </div>
            <input
              type="range"
              min="-60"
              max="60"
              step="2"
              name="text_offset_x"
              value={formData.text_offset_x || 0}
              onChange={handleChange}
              className="w-full h-7 cursor-pointer accent-amber-600"
            />
          </div>

          <div>
            <div className="flex items-center justify-between font-bold text-gray-700 mb-1">
              <span>Text Vertical Shift (Y)</span>
              <span className="font-mono text-amber-700">{formData.text_offset_y || 0}px</span>
            </div>
            <input
              type="range"
              min="-60"
              max="60"
              step="2"
              name="text_offset_y"
              value={formData.text_offset_y || 0}
              onChange={handleChange}
              className="w-full h-7 cursor-pointer accent-amber-600"
            />
          </div>
        </div>
      </div>

      {/* ── 8. Position & Order Controls ────────────────────────────── */}
      <div className="p-3.5 bg-slate-50 rounded-2xl border border-slate-200/80">
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-2 mb-2">
          <label className="text-xs font-bold text-gray-800 uppercase tracking-wider flex items-center gap-1.5">
            <Layers size={13} className="text-blue-600" /> Banner Position / Display Order
          </label>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => handlePositionPreset("first")}
              className="px-2.5 py-1 text-[10px] font-bold rounded-lg bg-white border border-gray-200 text-gray-700 hover:bg-gray-100 transition-colors"
            >
              Set First (#1)
            </button>
            <button
              type="button"
              onClick={() => handlePositionPreset("last")}
              className="px-2.5 py-1 text-[10px] font-bold rounded-lg bg-white border border-gray-200 text-gray-700 hover:bg-gray-100 transition-colors"
            >
              Set Last (#{Math.max(existingCount + 1, 99)})
            </button>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <input
            type="number"
            min={1}
            name="position"
            value={formData.position}
            onChange={handleChange}
            required
            className="w-28 h-10 px-3 rounded-xl border border-gray-200 bg-white font-extrabold text-sm text-gray-900 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none"
          />
          <span className="text-[11px] text-gray-500 font-medium">
            Lower numbers appear first within the chosen section (e.g. 1 = top priority).
          </span>
        </div>
      </div>

      {/* ── 5. Redirect Destination ─────────────────────────────────── */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div>
          <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1">
            Redirect Type
          </label>
          <select
            name="redirect_type"
            value={formData.redirect_type}
            onChange={handleChange}
            className="w-full h-10 px-3 rounded-xl border border-gray-200 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none transition-all bg-white text-xs font-bold text-gray-800"
          >
            <option value="url">External / Internal URL</option>
            <option value="category">Category Page</option>
            <option value="service">Service Detail</option>
            <option value="none">None (Non-clickable)</option>
          </select>
        </div>

        <div className="sm:col-span-2">
          <Input
            label="Redirect URL / Path"
            name="redirect_url"
            placeholder="e.g. /services/ac-repair or https://..."
            value={formData.redirect_url}
            onChange={handleChange}
          />
        </div>
      </div>

      {/* ── 6. Scheduling & Status ──────────────────────────────────── */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 p-3.5 bg-gray-50 rounded-2xl border border-gray-200/80">
        <div>
          <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1 flex items-center gap-1.5">
            <Calendar size={13} className="text-gray-500" /> Start Date (Optional)
          </label>
          <input
            type="datetime-local"
            name="start_date"
            value={formData.start_date}
            onChange={handleChange}
            className="w-full h-10 px-3 rounded-xl border border-gray-200 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none text-xs bg-white font-medium text-gray-700"
          />
        </div>

        <div>
          <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1 flex items-center gap-1.5">
            <Clock size={13} className="text-gray-500" /> End Date (Optional)
          </label>
          <input
            type="datetime-local"
            name="end_date"
            value={formData.end_date}
            onChange={handleChange}
            className="w-full h-10 px-3 rounded-xl border border-gray-200 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none text-xs bg-white font-medium text-gray-700"
          />
        </div>

        <div>
          <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1">
            Status
          </label>
          <select
            name="status"
            value={formData.status}
            onChange={handleChange}
            className="w-full h-10 px-3 rounded-xl border border-gray-200 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none text-xs bg-white font-bold text-gray-800"
          >
            <option value="active">Active (Visible)</option>
            <option value="inactive">Inactive (Disabled)</option>
          </select>
        </div>
      </div>

      {/* ── 7. Action Buttons ───────────────────────────────────────── */}
      <div className="flex justify-end gap-3 pt-4 border-t border-gray-100">
        <Button variant="outline" type="button" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant="primary"
          type="submit"
          icon={CheckCircle2}
          disabled={imageHasErrors}
        >
          {initialData ? "Update Banner" : "Create Banner"}
        </Button>
      </div>

      {/* Blocked submission warning */}
      {imageHasErrors && (
        <p className="text-[11px] text-red-600 font-bold text-right -mt-2 flex items-center justify-end gap-1">
          <AlertTriangle size={12} /> Fix image errors above before saving
        </p>
      )}
        </div>

        {/* ── Right Column: Sticky Live Preview Studio & Actions (5 cols on lg) ── */}
        <div className="lg:col-span-5 lg:sticky lg:top-0">
          {renderLivePreviewContent()}
        </div>
      </div>
    </form>
  );
};

export default BannerForm;
