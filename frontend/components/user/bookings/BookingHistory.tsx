"use client";

import React, { useState, useEffect } from "react";
import {
  Calendar,
  Clock,
  MapPin,
  CreditCard,
  ChevronRight,
  User,
  Phone,
  Info,
  CheckCircle2,
  XCircle,
  AlertCircle,
  MoreVertical,
  ArrowRight,
  Star,
  Navigation,
  KeyRound,
  X
} from "lucide-react";
import { message, Modal, Tabs, Button, Tag, Rate } from "antd";
import { API_URL, apiClient } from "@/config/api";
import { catalogImageUrl } from "@/utils/catalogImage";
import Navbar from "@/components/common/Navbar";
import { connectSocket } from "@/services/socket";
import { hasStoredSession } from "@/utils/sessionToken";
import LiveChatWidget from "@/components/chat/LiveChatWidget";
import BookingCustomerAmendments from "./BookingCustomerAmendments";
import UserRecurringPlans from "./UserRecurringPlans";

interface Booking {
  _id: string;
  booking_id: string;
  subservice_id: any;
  service_id?: any; // Legacy support
  provider_id: any;
  address_id: any;
  scheduled_at: string;
  booking_time: string;
  service_price: number;
  total_amount?: number; // Legacy support
  payable_amount?: number;
  status: string;
  payment_method: string;
  payment_status: string;
  startOtp?: string;
  startOtpVerified?: boolean;
  endOtp?: string;
  endOtpVerified?: boolean;
  is_reviewed?: boolean;
  createdAt: string;
}

const BookingHistory = () => {
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState("upcoming");
  const [messageApi, contextHolder] = message.useMessage();
  const [modal, modalContextHolder] = Modal.useModal();

  // Provider modal
  const [providerModal, setProviderModal] = useState<{ open: boolean; provider: any | null; booking?: any }>({
    open: false, provider: null,
  });
  const [maskedCallBusy, setMaskedCallBusy] = useState(false);

  // Live Tracking Modal State
  const [trackingModal, setTrackingModal] = useState<{ open: boolean; booking: any | null }>({
    open: false, booking: null
  });

  // Cancellation Modal State
  const [cancelModalVisible, setCancelModalVisible] = useState(false);
  const [cancellingBookingId, setCancellingBookingId] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [isCancelling, setIsCancelling] = useState(false);

  // Review Modal State
  const [reviewModal, setReviewModal] = useState<{ open: boolean; booking: Booking | null }>({
    open: false, booking: null
  });
  const [rating, setRating] = useState(5);
  const [comment, setComment] = useState("");
  const [isSubmittingReview, setIsSubmittingReview] = useState(false);

  useEffect(() => {
    fetchBookings(false);

    // Auto-refresh bookings every 3 seconds silently in background
    const interval = setInterval(() => {
      fetchBookings(true);
    }, 3000);

    const userData = localStorage.getItem("user");
    if (userData) {
      try {
        const user = JSON.parse(userData);
        const currentUserId = user?.id || user?._id;
        if (user && currentUserId) {
          const socket = connectSocket(currentUserId, 'user');
          const handleUpdate = () => {
            fetchBookings(true);
          };
          const handleOtpGenerated = (payload: any) => {
            fetchBookings(true);
            if (payload?.type === 'start') {
              messageApi.info("A new Start OTP has been generated. Share it with your service provider.");
            } else if (payload?.type === 'end') {
              messageApi.info("A new Completion OTP has been generated. Share it upon completion.");
            }
          };
          socket.on('booking_status_update', handleUpdate);
          socket.on('otp_generated', handleOtpGenerated);
          socket.on('booking_completed', handleUpdate);

          return () => {
            clearInterval(interval);
            socket.off('booking_status_update', handleUpdate);
            socket.off('otp_generated', handleOtpGenerated);
            socket.off('booking_completed', handleUpdate);
          };
        }
      } catch (e) {}
    }

    return () => clearInterval(interval);
  }, []);

  const fetchBookings = async (isBackground = false) => {

    if (!hasStoredSession()) return;

    try {
      if (!isBackground) setLoading(true);
      const res = await apiClient.get(`/bookings/my`);
      const data = res.data;

      let list: Booking[] = [];
      if (Array.isArray(data)) {
        list = data;
      } else if (data.data && Array.isArray(data.data)) {
        list = data.data;
      } else if (data.bookings && Array.isArray(data.bookings)) {
        list = data.bookings;
      }
      setBookings(list);
      // ponytail: keep open tracking & provider modals in sync so resent OTP is immediately visible
      setProviderModal(prev => {
        if (!prev.open || !prev.booking) return prev;
        const fresh = list.find(b => String(b._id) === String(prev.booking._id));
        return fresh ? { ...prev, booking: fresh, provider: fresh.provider_id || prev.provider } : prev;
      });
      setTrackingModal(prev => {
        if (!prev.open || !prev.booking) return prev;
        const fresh = list.find(b => String(b._id) === String(prev.booking._id));
        return fresh ? { ...prev, booking: fresh } : prev;
      });
    } catch (err) {
      console.error("Failed to fetch bookings", err);
      if (!isBackground) messageApi.error("Failed to load your bookings");
    } finally {
      if (!isBackground) setLoading(false);
    }
  };

  const submitReview = async () => {
    if (!reviewModal.booking) return;
    const b = reviewModal.booking;
    const subservice = b.subservice_id || b.service_id;

    const payload = {
      booking_id: b._id,
      provider_id: b.provider_id?._id || b.provider_id,
      service_id: subservice?.service_id?._id || subservice?.service_id || subservice?._id,
      subservice_id: subservice?._id || subservice,
      rating,
      comment
    };

    try {
      setIsSubmittingReview(true);
      await apiClient.post('/reviews', payload);
      messageApi.success("Thank you! Your review has been submitted.");
      setReviewModal({ open: false, booking: null });
      fetchBookings(true);
    } catch (err: any) {
      console.error("Failed to submit review:", err);
      messageApi.error(err.response?.data?.message || "Failed to submit review");
    } finally {
      setIsSubmittingReview(false);
    }
  };

  const handleCancelBooking = (bookingId: string) => {
    setCancellingBookingId(bookingId);
    setCancelModalVisible(true);
    setCancelReason("");
  };

  const submitCancellation = async () => {
    if (!cancellingBookingId || !cancelReason) {
      messageApi.warning("Please provide a reason for cancellation");
      return;
    }

    try {
      setIsCancelling(true);

      const res = await apiClient.put(`/bookings/${cancellingBookingId}/cancel`, {
        reason: cancelReason,
        cancelled_by: 'customer' // Explicitly set for backend clarity
      });

      if (res.status === 200) {
        messageApi.success("Booking cancelled successfully");
        setCancelModalVisible(false);
        fetchBookings();
      } else {
        messageApi.error(res.data?.message || "Failed to cancel booking");
      }
    } catch (err: any) {
      console.error("Cancellation error:", err);
      messageApi.error(err?.response?.data?.message || "An error occurred while cancelling");
    } finally {
      setIsCancelling(false);
    }
  };

  // Number masking: the customer never receives the provider's real number (the
  // booking API already redacts it). Calls go through the company-bridged
  // click-to-call, exactly like the customer app: the vendor dials both parties
  // and each side sees the virtual number.
  const startMaskedCall = async (booking: any) => {
    const bid = booking?.id || booking?._id || booking?.booking_id;
    if (!bid) {
      messageApi.error("Booking is not ready for a call yet.");
      return;
    }
    try {
      setMaskedCallBusy(true);
      const res = await apiClient.post(`/masking/bookings/${bid}/call`);
      messageApi.success(
        res.data?.message || "Connecting your call — you and the provider will each receive a call from our number."
      );
    } catch (err: any) {
      messageApi.error(err?.response?.data?.message || "Could not start the call. Please try again.");
    } finally {
      setMaskedCallBusy(false);
    }
  };

  const filterBookings = () => {
    switch (activeTab) {
      case "upcoming":
        return bookings.filter(b => ["pending", "provider_searching", "unassigned_timeout", "no_availability", "HIGH_DEMAND_TIMEOUT", "confirmed", "accepted", "ready_confirmed"].includes(b.status));
      case "ongoing":
        return bookings.filter(b => ["on_the_way", "reached", "arrived", "waiting_start_otp", "in_progress", "waiting_end_otp", "service_completed"].includes(b.status));
      case "completed":
        return bookings.filter(b => ["completed"].includes(b.status));
      default:
        return bookings;
    }
  };

  const isHighDemandTimeout = (booking: any) => {
    if (booking.isHighDemandTimeout || booking.status === 'unassigned_timeout' || booking.status === 'no_availability' || booking.status === 'HIGH_DEMAND_TIMEOUT') {
      return true;
    }
    const isUnaccepted = ['pending', 'provider_searching'].includes(booking.status) && !booking.provider_id?.user_id?.name;
    if (!isUnaccepted) return false;
    
    const createdTime = booking.createdAt ? new Date(booking.createdAt).getTime() : 0;
    if (!createdTime || isNaN(createdTime)) return false;

    const thirtyMinsMs = 30 * 60 * 1000;
    return (Date.now() - createdTime) >= thirtyMinsMs;
  };

  const getStatusConfig = (status: string) => {
    switch (status) {
      case 'pending':
      case 'provider_searching': return { color: 'orange', icon: <Clock size={14} />, label: 'Provider Searching' };
      case 'unassigned_timeout':
      case 'no_availability':
      case 'HIGH_DEMAND_TIMEOUT': return { color: 'amber', icon: <AlertCircle size={14} />, label: 'Unable to Find Provider' };
      case 'payment_pending': return { color: 'orange', icon: <Clock size={14} />, label: 'Payment In Progress' };
      case 'payment_failed': return { color: 'red', icon: <AlertCircle size={14} />, label: 'Payment Failed' };
      case 'expired': return { color: 'default', icon: <XCircle size={14} />, label: 'Expired' };
      case 'confirmed':
      case 'accepted':
      case 'ready_confirmed': return { color: 'blue', icon: <CheckCircle2 size={14} />, label: 'Provider Assigned' };
      case 'on_the_way': return { color: 'cyan', icon: <Navigation size={14} />, label: 'On The Way' };
      case 'reached':
      case 'arrived': return { color: 'emerald', icon: <MapPin size={14} />, label: 'Provider Arrived' };
      case 'waiting_start_otp': return { color: 'blue', icon: <Clock size={14} />, label: 'Start OTP Ready' };
      case 'in_progress': return { color: 'purple', icon: <ArrowRight size={14} />, label: 'Service In Progress' };
      case 'waiting_end_otp': return { color: 'purple', icon: <Clock size={14} />, label: 'End OTP Required' };
      case 'service_completed': return { color: 'orange', icon: <Clock size={14} />, label: 'Payment Pending' };
      case 'completed': return { color: 'green', icon: <CheckCircle2 size={14} />, label: 'Completed' };
      case 'cancelled': return { color: 'red', icon: <XCircle size={14} />, label: 'Cancelled' };
      case 'rejected': return { color: 'default', icon: <XCircle size={14} />, label: 'Rejected' };
      default: return { color: 'default', icon: <Info size={14} />, label: 'In Progress' };
    }
  };

  const getTimelineSteps = (booking: any) => {
    const raw = booking.status;
    if (raw === 'unassigned_timeout' || raw === 'no_availability' || raw === 'HIGH_DEMAND_TIMEOUT') {
      return (
        <div className="flex items-center gap-2 text-amber-700 font-bold text-xs bg-amber-50 border border-amber-200 px-4 py-2 rounded-full">
          <AlertCircle size={16} /> 😔 Sorry! We couldn't find a provider. Please try another time. 💙
        </div>
      );
    }
    if (raw === 'expired' || raw === 'payment_failed') {
      return (
        <div className="flex items-center gap-2 text-amber-700 font-bold text-xs bg-amber-50 border border-amber-200 px-4 py-2 rounded-full">
          <AlertCircle size={16} /> This booking expired before it was confirmed. Please book again.
        </div>
      );
    }
    if (['pending', 'provider_searching'].includes(raw)) {
      const expiresAt = booking.provider_search_expires_at ? new Date(booking.provider_search_expires_at).getTime() : 0;
      const remainingMs = Math.max(0, expiresAt - Date.now());
      const remainingMinutes = Math.floor(remainingMs / 60000);
      const remainingSeconds = Math.floor((remainingMs % 60000) / 1000);
      const timerStr = expiresAt > 0 ? `${remainingMinutes.toString().padStart(2, '0')}:${remainingSeconds.toString().padStart(2, '0')}` : 'Searching...';

      return (
        <div className="flex items-center justify-between bg-amber-50/80 border border-amber-200 px-4 py-2.5 rounded-2xl mt-2">
          <div className="flex items-center gap-2 text-amber-800 text-xs font-bold">
            <span className="relative flex h-2.5 w-2.5">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
              <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-amber-500"></span>
            </span>
            🔎 Finding best provider near you...
          </div>
          {expiresAt > 0 && (
            <span className="text-amber-900 font-mono font-bold text-xs bg-amber-100/80 px-2 py-0.5 rounded-lg">
              ⏱️ {timerStr}
            </span>
          )}
        </div>
      );
    }
    if (raw === 'cancelled' || raw === 'rejected') {
      return (
        <div className="flex items-center gap-2 text-red-500 font-bold text-xs bg-red-50 px-4 py-2 rounded-full">
          <XCircle size={16} /> Booking Cancelled
        </div>
      );
    }
    const currentStepLabel = (() => {
      if (raw === 'service_completed') return 'Payment Pending';
      if (raw === 'completed') return 'Service Completed';
      if (['in_progress', 'waiting_end_otp'].includes(raw)) return 'Service In Progress';
      if (['reached', 'arrived', 'waiting_start_otp'].includes(raw)) return 'Reached Location';
      if (raw === 'on_the_way') return 'On the way';
      if (['accepted', 'confirmed', 'ready_confirmed'].includes(raw)) return 'Accepted';
      return 'Searching Provider';
    })();

    const stepIndex = (() => {
      if (raw === 'completed') return 6;
      if (raw === 'service_completed') return 5;
      if (['in_progress', 'waiting_end_otp'].includes(raw)) return 4;
      if (['reached', 'arrived', 'waiting_start_otp'].includes(raw)) return 3;
      if (raw === 'on_the_way') return 2;
      if (['accepted', 'confirmed', 'ready_confirmed'].includes(raw)) return 1;
      return 0;
    })();

    const progressPercentage = Math.min(100, Math.round((stepIndex / 5) * 100));

    return (
      <div className="w-full mt-3 bg-slate-50/80 border border-slate-100 p-3 rounded-2xl space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[10px] font-black text-slate-500 uppercase tracking-wider flex items-center gap-1.5">
            <Clock size={12} className="text-[#1D2B83]" />
            Status: <strong className="text-[#1D2B83] font-black">{currentStepLabel}</strong>
          </span>
          <button type="button"
            onClick={() => setTrackingModal({ open: true, booking })}
            className="text-[10px] font-black text-[#1D2B83] hover:text-blue-700 bg-white hover:bg-blue-50 px-2.5 py-1 rounded-lg border border-blue-100 shadow-2xs transition-all flex items-center gap-1 cursor-pointer"
          >
            Track Live Progress <ArrowRight size={10} />
          </button>
        </div>
        <div className="w-full h-2 bg-slate-200/60 rounded-full overflow-hidden">
          <div
            className="h-full bg-gradient-to-r from-blue-600 to-[#1D2B83] rounded-full transition-all duration-500"
            style={{ width: `${progressPercentage}%` }}
          />
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-slate-50/50">
      {contextHolder}
      {modalContextHolder}
      <Navbar />

      <div className="max-w-[1440px] mx-auto px-1 pt-8 pb-10">
        <div className="text-center mb-10">
          <h1 className="text-3xl font-black text-slate-800 tracking-tight">My Bookings</h1>
          <div className="w-12 h-1 bg-[#1D2B83] mx-auto mt-2 rounded-full opacity-20" />
        </div>

        {(() => {
          const upcomingCount = bookings.filter(b => ["pending", "provider_searching", "unassigned_timeout", "no_availability", "HIGH_DEMAND_TIMEOUT", "confirmed", "accepted", "ready_confirmed"].includes(b.status)).length;
          const ongoingCount  = bookings.filter(b => ["on_the_way", "reached", "arrived", "waiting_start_otp", "in_progress", "waiting_end_otp", "service_completed"].includes(b.status)).length;
          const completedCount = bookings.filter(b => ["completed"].includes(b.status)).length;

          return (
            <div className="mb-8">
              <Tabs
                activeKey={activeTab}
                onChange={setActiveTab}
                className="custom-tabs"
                items={[
                  { key: 'upcoming', label: `Upcoming${upcomingCount > 0 ? ` (${upcomingCount})` : ''}` },
                  { key: 'ongoing', label: `Ongoing${ongoingCount > 0 ? ` (${ongoingCount})` : ''}` },
                  { key: 'completed', label: `Completed${completedCount > 0 ? ` (${completedCount})` : ''}` },
                ]}
              />
            </div>
          );
        })()}

        {/* Recurring plan management — view / pause / resume / cancel / price approval */}
        <UserRecurringPlans />

        {loading ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-6">
            {[1, 2, 3, 4, 5, 6, 7, 8].map(i => (
              <div key={i} className="bg-white rounded-3xl p-6 shadow-sm border border-slate-100 animate-pulse">
                <div className="flex gap-4 mb-4">
                  <div className="w-16 h-16 bg-slate-50 rounded-2xl" />
                  <div className="flex-1 space-y-2">
                    <div className="h-4 bg-slate-50 rounded w-3/4" />
                    <div className="h-6 bg-slate-50 rounded w-1/2" />
                  </div>
                </div>
                <div className="space-y-3">
                  <div className="h-3 bg-slate-50 rounded w-full" />
                  <div className="h-3 bg-slate-50 rounded w-full" />
                  <div className="h-3 bg-slate-50 rounded w-2/3" />
                </div>
              </div>
            ))}
          </div>
        ) : filterBookings().length === 0 ? (
          <div className="bg-white rounded-[3rem] p-20 text-center shadow-sm border border-slate-100">
            <div className="w-24 h-24 bg-slate-50 rounded-full flex items-center justify-center mx-auto mb-6">
              <Calendar className="text-slate-200" size={40} />
            </div>
            <h3 className="text-2xl font-black text-slate-800 tracking-tight">No {activeTab} bookings</h3>
            <p className="text-slate-400 font-medium mt-2 max-w-sm mx-auto">
              Your service history is currently empty for this category.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-6">
            {filterBookings().map((booking) => {
              const subservice = booking.subservice_id || booking.service_id;
              const imageUrl = catalogImageUrl(subservice?.image) || null;
              const statusCfg = getStatusConfig(booking.status);

              return (
                <div key={booking._id} className="bg-white rounded-[2rem] overflow-hidden shadow-sm hover:shadow-xl transition-all duration-300 border border-slate-100 flex flex-col h-full group">
                  {/* Header: Image, Title, Price */}
                  <div className="p-5 flex items-start gap-4">
                    <div className="w-16 h-16 rounded-2xl overflow-hidden bg-slate-50 flex-shrink-0 border border-slate-100">
                      {imageUrl ? (
                        <img src={imageUrl} alt={subservice?.subservice_name} className="w-full h-full object-cover group-hover:scale-110 transition-transform duration-500" />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-slate-300">
                          <Info size={24} />
                        </div>
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <h3 className="font-bold text-slate-800 truncate text-sm mb-1 group-hover:text-blue-600 transition-colors">
                        {subservice?.subservice_name || subservice?.service_name}
                      </h3>
                      <p className="text-xl font-black text-[#1D2B83] tracking-tight">
                        ₹{booking.payable_amount ?? booking.total_amount ?? booking.service_price}
                      </p>
                    </div>
                  </div>

                  <div className="px-5 pb-5 flex-1 flex flex-col">
                    {/* ID & Status Row */}
                    <div className="flex items-center justify-between mb-4">
                      <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest bg-slate-50 px-2 py-1 rounded-md">
                        {booking.booking_id}
                      </span>
                      <Tag color={statusCfg.color} className="m-0 rounded-full border-none px-2.5 py-0.5 text-[9px] font-black uppercase tracking-wider flex items-center gap-1">
                        {statusCfg.icon}
                        {statusCfg.label}
                      </Tag>
                    </div>

                    {/* Compact date / time / location row */}
                    <div className="flex items-center gap-2 flex-wrap px-5 py-2.5 border-y border-slate-50 bg-slate-50/40 text-[11px] font-bold text-slate-500">
                      <span className="flex items-center gap-1">
                        <Calendar size={11} className="text-blue-400" />
                        {new Date(booking.scheduled_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}
                      </span>
                      <span className="text-slate-200">·</span>
                      <span className="flex items-center gap-1">
                        <Clock size={11} className="text-orange-400" />
                        {booking.booking_time}
                      </span>
                      <span className="text-slate-200">·</span>
                      <span className="flex items-center gap-1 truncate max-w-[90px]">
                        <MapPin size={11} className="text-emerald-500 flex-shrink-0" />
                        {booking.address_id?.city || booking.address_id?.address_line?.split(',')[0] || 'Bangalore'}
                      </span>
                    </div>

                    {/* Clean Action-Based Progress Timeline */}
                    {getTimelineSteps(booking)}

                    {/* Provider Info — clickable */}
                    <button type="button"
                      onClick={() => {
                        const isProviderConfirmed = !['pending', 'provider_searching'].includes(booking.status);
                        const p = booking.provider_id;
                        if (isProviderConfirmed && p?.user_id?.name) setProviderModal({ open: true, provider: p, booking });
                      }}
                      className={`mt-3 flex items-center gap-3 bg-slate-50 hover:bg-blue-50 border border-transparent hover:border-blue-100 p-3 rounded-2xl transition-all w-full text-left ${!['pending', 'provider_searching'].includes(booking.status) && booking.provider_id?.user_id?.name ? 'cursor-pointer' : 'cursor-default'
                        }`}
                    >
                      <div className="w-8 h-8 rounded-full bg-white border border-slate-100 flex items-center justify-center shadow-sm flex-shrink-0">
                        <User size={14} className="text-slate-400" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-[9px] font-black text-slate-400 uppercase tracking-tighter leading-none mb-0.5">Service Provider</p>
                        <p className="text-xs font-black text-slate-700 truncate">
                          {!['pending', 'provider_searching'].includes(booking.status) && booking.provider_id?.user_id?.name ? booking.provider_id.user_id.name : 'Searching...'}
                        </p>
                        {booking.status === 'delayed' ? (
                          <div className="mt-1 flex items-center gap-2">
                            <span className="text-[10px] font-bold text-amber-700 bg-amber-50 px-2 py-0.5 rounded-md border border-amber-200">
                              ⚠️ Provider is running late
                            </span>
                          </div>
                        ) : booking.status === 'expired' ? (
                          <div className="mt-1 flex items-center gap-2">
                            <span className="text-[10px] font-bold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-md border border-indigo-200">
                              🔄 Finding replacement provider...
                            </span>
                          </div>
                        ) : ['on_the_way'].includes(booking.status) ? (
                          <div className="mt-1 flex items-center gap-2">
                            <span className="text-[10px] font-bold text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-100">
                              Provider is on the way
                            </span>
                            {(booking as any).estimatedArrivalTime && (
                              <span className="text-[10px] font-black text-blue-600 bg-blue-50 px-2 py-0.5 rounded-md border border-blue-100">
                                ETA: {new Date((booking as any).estimatedArrivalTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                              </span>
                            )}
                          </div>
                        ) : ['reached', 'arrived', 'waiting_start_otp'].includes(booking.status) ? (
                          <div className="mt-1 flex items-center gap-2">
                            <span className="text-[10px] font-bold text-amber-700 bg-amber-50 px-2 py-0.5 rounded-md border border-amber-200">
                              📍 Provider has arrived
                            </span>
                          </div>
                        ) : ['in_progress', 'waiting_end_otp'].includes(booking.status) ? (
                          <div className="mt-1 flex items-center gap-2">
                            <span className="text-[10px] font-bold text-purple-700 bg-purple-50 px-2 py-0.5 rounded-md border border-purple-200">
                              ⚡ Service is in progress
                            </span>
                          </div>
                        ) : ['completed'].includes(booking.status) ? (
                          <div className="mt-1 flex items-center gap-2">
                            <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200">
                              ✅ Service completed
                            </span>
                          </div>
                        ) : ['accepted', 'confirmed', 'ready_confirmed'].includes(booking.status) ? (
                          <div className="mt-1 flex items-center gap-2">
                            <span className="text-[10px] font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded-md border border-blue-200">
                              Provider assigned
                            </span>
                          </div>
                        ) : null}
                      </div>
                      {!['pending', 'provider_searching'].includes(booking.status) && booking.provider_id?.user_id?.name && (
                        <ChevronRight size={14} className="text-slate-300 flex-shrink-0" />
                      )}
                    </button>

                    {/* Start OTP Display */}
                    {(() => {
                      const sOtp = (booking as any).start_otp || (booking.startOtp && booking.startOtp.length <= 6 ? booking.startOtp : null);
                      if (!['accepted', 'confirmed', 'ready_confirmed', 'on_the_way', 'reached', 'arrived', 'waiting_start_otp'].includes(booking.status) || (booking as any).startOtpVerified || !sOtp) return null;
                      return (
                        <div className="mt-3 bg-gradient-to-r from-blue-50 to-indigo-50 border border-blue-100 p-3.5 rounded-2xl flex flex-col gap-2">
                          <div className="flex items-center justify-between">
                            <span className="text-[11px] font-black text-blue-900 uppercase tracking-wide flex items-center gap-1.5">
                              <KeyRound size={13} className="text-blue-600" /> Start OTP
                            </span>
                            <span className="text-[10px] font-bold text-blue-500 bg-blue-100/60 px-2 py-0.5 rounded-full">
                              Valid 15m
                            </span>
                          </div>
                          <div className="flex items-center justify-between bg-white px-3 py-2 rounded-xl border border-blue-200 shadow-2xs">
                            <div className="flex gap-1.5">
                              {String(sOtp).padStart(4, '0').split('').map((d: string, i: number) => (
                                <span key={i} className="w-6 h-7 bg-blue-50/80 border border-blue-200 rounded-md text-slate-900 font-black text-sm flex items-center justify-center">
                                  {d}
                                </span>
                              ))}
                            </div>
                            <span className="text-[10px] font-bold text-blue-600">Share with Provider</span>
                          </div>
                        </div>
                      );
                    })()}

                    {/* End OTP Display */}
                    {(() => {
                      const eOtp = (booking as any).completion_otp || (booking as any).end_otp || (booking.endOtp && booking.endOtp.length <= 6 ? booking.endOtp : null);
                      if (!['in_progress', 'waiting_end_otp', 'service_completed'].includes(booking.status) || (booking as any).endOtpVerified || !eOtp) return null;
                      return (
                        <div className="mt-3 bg-gradient-to-r from-purple-50 to-pink-50 border border-purple-100 p-3.5 rounded-2xl flex flex-col gap-2">
                          <div className="flex items-center justify-between">
                            <span className="text-[11px] font-black text-purple-900 uppercase tracking-wide flex items-center gap-1.5">
                              <KeyRound size={13} className="text-purple-600" /> Completion OTP
                            </span>
                            <span className="text-[10px] font-bold text-purple-500 bg-purple-100/60 px-2 py-0.5 rounded-full">
                              Valid 15m
                            </span>
                          </div>
                          <div className="flex items-center justify-between bg-white px-3 py-2 rounded-xl border border-purple-200 shadow-2xs">
                            <div className="flex gap-1.5">
                              {String(eOtp).padStart(4, '0').split('').map((d: string, i: number) => (
                                <span key={i} className="w-6 h-7 bg-purple-50/80 border border-purple-200 rounded-md text-purple-950 font-black text-sm flex items-center justify-center">
                                  {d}
                                </span>
                              ))}
                            </div>
                            <span className="text-[10px] font-bold text-purple-600">Share on Completion</span>
                          </div>
                        </div>
                      );
                    })()}

                    {/* High Demand Notice (>30 mins unaccepted) */}
                    {isHighDemandTimeout(booking) && (
                      <div className="mt-3 p-3.5 bg-amber-50 border border-amber-200 rounded-2xl flex flex-col gap-2">
                        <div className="flex items-center gap-1.5 text-amber-950 font-black text-[11px] uppercase tracking-wider">
                          <AlertCircle size={14} className="text-amber-600 shrink-0" />
                          High Demand Notice
                        </div>
                        <p className="text-[11px] font-semibold text-amber-800 leading-snug">
                          No service person accepted your booking yet due to high demand in your area. Please try again or re-book.
                        </p>
                        <div className="flex items-center gap-2 pt-1">
                          <button type="button"
                            onClick={() => {
                              const subservice = booking.subservice_id || booking.service_id;
                              const subName = typeof subservice === 'object' ? (subservice?.subservice_name || subservice?.service_name) : null;
                              if (subName) {
                                window.location.href = `/services?search=${encodeURIComponent(subName)}`;
                              } else {
                                window.location.href = `/services`;
                              }
                            }}
                            className="flex-1 py-1.5 bg-amber-500 hover:bg-amber-600 text-slate-950 font-extrabold text-[10px] uppercase tracking-wider rounded-xl transition-all shadow-2xs text-center cursor-pointer"
                          >
                            Try Again / Re-book
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                  {/* Footer Actions */}
                  <div className="p-4 bg-slate-50/30 flex gap-2 border-t border-slate-100">
                    {['pending', 'provider_searching', 'accepted'].includes(booking.status) && (
                      <Button
                        danger
                        type="text"
                        size="small"
                        className="flex-1 font-black text-[10px] uppercase tracking-widest h-10 rounded-xl hover:bg-red-50 transition-colors cursor-pointer"
                        onClick={() => handleCancelBooking(booking._id)}
                      >
                        Cancel
                      </Button>
                    )}
                    {booking.status === 'completed' && (
                      booking.is_reviewed ? (
                        <div className="flex-1 flex items-center justify-center gap-1.5 bg-emerald-50 border border-emerald-100 rounded-xl px-3 h-10 text-[10px] font-black text-emerald-600 uppercase tracking-wider">
                          <Star size={12} className="fill-emerald-500 text-emerald-500" /> Reviewed
                        </div>
                      ) : (
                        <Button
                          type="primary"
                          size="small"
                          className="flex-1 bg-amber-500 hover:bg-amber-600 border-none font-black text-[10px] uppercase tracking-widest h-10 rounded-xl shadow-md text-slate-950 cursor-pointer flex items-center justify-center gap-1.5"
                          onClick={() => {
                            setRating(5);
                            setComment("");
                            setReviewModal({ open: true, booking });
                          }}
                        >
                          <Star size={13} className="fill-slate-950 text-slate-950" /> Add Review
                        </Button>
                      )
                    )}
                    <Button
                      type="primary"
                      size="small"
                      className="flex-1 bg-[#1D2B83] border-none font-black text-[10px] uppercase tracking-widest h-10 rounded-xl shadow-md shadow-blue-900/10 cursor-pointer"
                      onClick={() => {
                        const isProviderConfirmed = !['pending', 'provider_searching'].includes(booking.status);
                        const p = booking.provider_id;
                        if (isProviderConfirmed && p?.user_id?.name) {
                          setProviderModal({ open: true, provider: p, booking });
                        } else {
                          messageApi.info("Provider details will be visible once they accept the request.");
                        }
                      }}
                    >
                      Details
                    </Button>
                  </div>
                  {/* Amendment / recurring actions — only renders when at least one applies. */}
                  <div className="px-4 pb-4 bg-slate-50/30">
                    <BookingCustomerAmendments booking={booking as any} onChanged={() => fetchBookings(true)} />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Cancellation Reason Modal */}
      <Modal
        title={
          <div className="flex items-center gap-2 text-red-600">
            <XCircle size={20} />
            <span className="font-black uppercase tracking-tight">Cancel Booking</span>
          </div>
        }
        open={cancelModalVisible}
        onCancel={() => !isCancelling && setCancelModalVisible(false)}
        footer={[
          <Button
            key="back"
            onClick={() => setCancelModalVisible(false)}
            disabled={isCancelling}
            className="rounded-xl font-bold uppercase text-[10px] tracking-widest h-10"
          >
            Go Back
          </Button>,
          <Button
            key="submit"
            danger
            type="primary"
            loading={isCancelling}
            onClick={submitCancellation}
            className="rounded-xl font-bold uppercase text-[10px] tracking-widest h-10 px-6"
          >
            Confirm Cancellation
          </Button>,
        ]}
        centered
        width={550}
        className="premium-modal"
      >
        <div className="py-4">
          {(() => {
            const bookingToCancel = bookings.find(b => b._id === cancellingBookingId);
            const amt = bookingToCancel?.payable_amount || bookingToCancel?.service_price || bookingToCancel?.total_amount || 0;
            // ponytail: match backend rules — free cancel before provider acceptance, ₹50 after
            const providerAccepted = ['accepted', 'assigned', 'on_the_way', 'arrived'].includes(bookingToCancel?.status || '');
            const fee = providerAccepted ? 50 : 0;
            const refund = Math.max(0, amt - fee);

            const isPaid = bookingToCancel?.payment_status === 'paid';

            return (
              <>
                {isPaid ? (
                  <>
                    <div className="mb-4 p-4 bg-slate-50 border border-slate-100 rounded-2xl">
                      <h4 className="text-xs font-black text-slate-800 uppercase tracking-widest mb-3">Refund Breakdown</h4>
                      <div className="flex justify-between text-sm font-medium text-slate-500 mb-2">
                        <span>Service Amount:</span>
                        <span>₹{amt}</span>
                      </div>
                      {fee > 0 && (
                        <div className="flex justify-between text-sm font-medium text-red-400 mb-3">
                          <span>Cancellation Fee:</span>
                          <span>-₹{fee}</span>
                        </div>
                      )}
                      <div className="flex justify-between text-base font-black text-emerald-600 border-t border-slate-200 pt-3">
                        <span>Refund Amount:</span>
                        <span>₹{refund}</span>
                      </div>
                    </div>
                    <p className="text-[11px] font-bold text-amber-600 bg-amber-50 p-3 rounded-xl mb-6">
                      ⚠️ Refund will be credited within 5-7 business days.
                    </p>
                  </>
                ) : (
                  <div className="mb-4 p-4 bg-emerald-50 border border-emerald-100 rounded-2xl">
                    <p className="text-sm font-bold text-emerald-700">
                      {fee === 0
                        ? '✅ No charges will be applied for this cancellation.'
                        : `⚠️ A cancellation fee of ₹${fee} may apply.`}
                    </p>
                  </div>
                )}
                
                <div className="space-y-4">
                  <label className="text-[10px] font-black uppercase tracking-widest text-slate-400 block ml-1">
                    Select Reason
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      "Changed my plans",
                      "Booked by mistake",
                      "Found another provider",
                      "Price issue",
                      "Provider delay",
                      "Other"
                    ].map((reason) => (
                      <button type="button"
                        key={reason}
                        onClick={() => setCancelReason(reason)}
                        className={`text-left px-4 py-2.5 rounded-xl border-2 transition-all text-xs font-bold ${cancelReason === reason
                          ? 'border-[#1D2B83] bg-blue-50 text-[#1D2B83]'
                          : 'border-slate-100 text-slate-500 hover:border-slate-200'
                          }`}
                      >
                        {reason}
                      </button>
                    ))}
                  </div>

                  {cancelReason === "Other" || (!["Changed my plans", "Booked by mistake", "Found another provider", "Price issue", "Provider delay", "Other"].includes(cancelReason) && cancelReason !== "") ? (
                    <div className="mt-4 animate-in fade-in slide-in-from-top-2">
                      <label className="text-[10px] font-black uppercase tracking-widest text-slate-400 block ml-1 mb-2">
                        Please specify
                      </label>
                      <textarea
                        className="w-full rounded-xl border-2 border-slate-100 p-3 text-xs font-medium focus:border-[#1D2B83] outline-none transition-all min-h-[80px]"
                        placeholder="Tell us more..."
                        value={["Changed my plans", "Booked by mistake", "Found another provider", "Price issue", "Provider delay", "Other"].includes(cancelReason) ? "" : cancelReason}
                        onChange={(e) => setCancelReason(e.target.value)}
                      />
                    </div>
                  ) : null}
                </div>
              </>
            );
          })()}
        </div>
      </Modal>

      {/* Provider Detail Modal — pure CSS */}
      {providerModal.open && providerModal.provider && (() => {
        const p = providerModal.provider;
        const name = p?.user_id?.name ?? "Provider";
        const lat = p?.live_location?.coordinates?.[1];
        const lng = p?.live_location?.coordinates?.[0];
        const mapsUrl = (lat !== undefined && lng !== undefined)
          ? `https://www.google.com/maps?q=${lat},${lng}`
          : `https://www.google.com/maps/search/${encodeURIComponent(name + " service provider")}`;

        return (
          <div className="fixed inset-0 z-[90] flex items-end sm:items-center justify-center animate-in fade-in duration-200">
            {/* Backdrop */}
            <div
              className="absolute inset-0 bg-black/40 backdrop-blur-sm"
              onClick={() => setProviderModal({ open: false, provider: null })}
            />

            {/* Panel */}
            <div className="relative z-10 w-full sm:max-w-sm bg-white rounded-t-3xl sm:rounded-3xl shadow-2xl overflow-hidden animate-in slide-in-from-bottom-4 sm:slide-in-from-bottom-0 sm:zoom-in-95 duration-300">
              {/* Handle (mobile) */}
              <div className="flex justify-center pt-3 pb-1 sm:hidden">
                <div className="w-10 h-1 rounded-full bg-slate-200" />
              </div>

              {/* Header */}
              <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
                <p className="text-xs font-black text-slate-400 uppercase tracking-widest">Service Provider</p>
                <button type="button"
                  onClick={() => setProviderModal({ open: false, provider: null })}
                  className="w-7 h-7 rounded-xl bg-slate-100 hover:bg-slate-200 flex items-center justify-center transition-all"
                >
                  <X size={14} className="text-slate-500" />
                </button>
              </div>

              {/* Body */}
              <div className="px-6 py-5 space-y-4 max-h-[80vh] overflow-y-auto">

                {/* Avatar + name */}
                <div className="flex items-center gap-4">
                  <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-[#1D2B83] to-[#3b4cb8] flex items-center justify-center shadow-lg shadow-blue-900/20 flex-shrink-0">
                    <span className="text-xl font-black text-white">{name.charAt(0).toUpperCase()}</span>
                  </div>
                  <div>
                    <p className="text-base font-black text-slate-900">{name}</p>
                    <p className="text-[11px] text-slate-400 font-medium mt-0.5">Verified BharatClap Provider</p>
                  </div>
                </div>

                {/* Masked call — no raw number is ever shown or dialed */}
                {providerModal.booking ? (
                  <button type="button"
                    onClick={() => startMaskedCall(providerModal.booking)}
                    disabled={maskedCallBusy}
                    className="w-full flex items-center gap-3 px-4 py-3 bg-emerald-50 border border-emerald-100 rounded-2xl hover:bg-emerald-100 transition-all group disabled:opacity-60 text-left"
                  >
                    <div className="w-9 h-9 rounded-xl bg-emerald-100 group-hover:bg-emerald-200 flex items-center justify-center flex-shrink-0 transition-all">
                      <Phone size={16} className="text-emerald-600" />
                    </div>
                    <div>
                      <p className="text-[10px] font-black text-emerald-500 uppercase tracking-wider">{maskedCallBusy ? "Connecting…" : "Call Provider"}</p>
                      <p className="text-sm font-black text-emerald-800">Private bridge call · numbers stay masked</p>
                    </div>
                  </button>
                ) : (
                  <div className="flex items-center gap-3 px-4 py-3 bg-slate-50 border border-slate-100 rounded-2xl">
                    <Phone size={16} className="text-slate-300" />
                    <p className="text-sm font-bold text-slate-400">Call available once a provider is assigned</p>
                  </div>
                )}

                {/* Track / Maps */}
                <a href={mapsUrl} target="_blank" rel="noopener noreferrer"
                  className="flex items-center gap-3 px-4 py-3 bg-blue-50 border border-blue-100 rounded-2xl hover:bg-blue-100 transition-all group"
                >
                  <div className="w-9 h-9 rounded-xl bg-[#1D2B83]/10 group-hover:bg-[#1D2B83]/20 flex items-center justify-center flex-shrink-0 transition-all">
                    <Navigation size={16} className="text-[#1D2B83]" />
                  </div>
                  <div>
                    <p className="text-[10px] font-black text-blue-500 uppercase tracking-wider">
                      {(lat !== undefined && lng !== undefined) ? "Track Live Location" : "Search on Maps"}
                    </p>
                    <p className="text-sm font-black text-blue-800">
                      {(lat !== undefined && lng !== undefined) ? `${lat.toFixed(4)}°N, ${lng.toFixed(4)}°E` : "Open Google Maps →"}
                    </p>
                  </div>
                </a>

                {/* OTP Section for Customer */}
                {(() => {
                  const b = providerModal.booking;
                  if (!b) return null;
                  const startOtp = b.start_otp || (b.startOtp && b.startOtp.length <= 6 ? b.startOtp : null);
                  const endOtp = b.completion_otp || b.end_otp || (b.endOtp && b.endOtp.length <= 6 ? b.endOtp : null);
                  const isStartOtpState = ['accepted', 'confirmed', 'ready_confirmed', 'on_the_way', 'reached', 'arrived', 'waiting_start_otp'].includes(b.status) && !b.startOtpVerified;
                  const isEndOtpState = ['in_progress', 'waiting_end_otp', 'service_completed'].includes(b.status) && !b.endOtpVerified;

                  if (isStartOtpState && startOtp) {
                    const otpDigits = String(startOtp).padStart(4, '0').split('');
                    return (
                      <div className="bg-gradient-to-br from-blue-50 to-indigo-50 border border-blue-100 rounded-2xl p-4 text-center space-y-2">
                        <p className="text-xs font-black text-blue-900 uppercase tracking-wider">Share Start OTP</p>
                        <p className="text-[11px] text-blue-600 font-medium">Share this OTP with your provider to start the service.</p>
                        <div className="flex items-center justify-center gap-2 pt-1">
                          {otpDigits.map((digit, idx) => (
                            <div key={idx} className="w-11 h-12 bg-white border border-blue-200 rounded-xl flex items-center justify-center text-xl font-black text-blue-900 shadow-sm">
                              {digit}
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  }

                  if (isEndOtpState && endOtp) {
                    const otpDigits = String(endOtp).padStart(4, '0').split('');
                    return (
                      <div className="bg-gradient-to-br from-purple-50 to-pink-50 border border-purple-100 rounded-2xl p-4 text-center space-y-2">
                        <p className="text-xs font-black text-purple-900 uppercase tracking-wider">Share Completion OTP</p>
                        <p className="text-[11px] text-purple-600 font-medium">Share this OTP with your provider to complete the service.</p>
                        <div className="flex items-center justify-center gap-2 pt-1">
                          {otpDigits.map((digit, idx) => (
                            <div key={idx} className="w-11 h-12 bg-white border border-purple-200 rounded-xl flex items-center justify-center text-xl font-black text-purple-900 shadow-sm">
                              {digit}
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  }

                  return null;
                })()}

                {/* Booking Summary inside Details Modal */}
                {providerModal.booking && (() => {
                  const b = providerModal.booking;
                  const sub = b.subservice_id || b.service_id;
                  const sName = sub?.subservice_name || sub?.service_name || "General Service";
                  return (
                    <div className="bg-slate-50 border border-slate-100 rounded-2xl p-4 space-y-2 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-400 uppercase text-[10px]">Booking ID</span>
                        <span className="font-black text-slate-800">{b.booking_id || b._id}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-400 uppercase text-[10px]">Service</span>
                        <span className="font-bold text-indigo-600">{sName}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-400 uppercase text-[10px]">Amount</span>
                        <span className="font-black text-slate-900">₹{b.payable_amount || b.service_price}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-slate-400 uppercase text-[10px]">Payment Method</span>
                        <span className="font-bold text-slate-700 capitalize">{b.payment_method || 'Online'}</span>
                      </div>
                    </div>
                  );
                })()}

              </div>
            </div>
          </div>
        );
      })()}

      {/* Add Review Modal */}
      <Modal
        title={
          <div className="flex items-center gap-2 text-slate-900">
            <Star className="fill-amber-400 text-amber-400" size={20} />
            <span className="font-black uppercase tracking-tight">Rate & Review Service</span>
          </div>
        }
        open={reviewModal.open}
        onCancel={() => !isSubmittingReview && setReviewModal({ open: false, booking: null })}
        footer={[
          <Button
            key="back"
            onClick={() => setReviewModal({ open: false, booking: null })}
            disabled={isSubmittingReview}
            className="rounded-xl font-bold uppercase text-[10px] tracking-widest h-10"
          >
            Cancel
          </Button>,
          <Button
            key="submit"
            type="primary"
            loading={isSubmittingReview}
            onClick={submitReview}
            className="rounded-xl font-bold uppercase text-[10px] tracking-widest h-10 px-6 bg-[#1D2B83] border-none"
          >
            Submit Review
          </Button>,
        ]}
        centered
        width={500}
        className="premium-modal"
      >
        {reviewModal.booking && (() => {
          const b = reviewModal.booking;
          const subservice = b.subservice_id || b.service_id;
          const serviceName = subservice?.subservice_name || subservice?.service_name || "Service";
          const providerName = b.provider_id?.user_id?.name || "Service Provider";

          return (
            <div className="py-4 space-y-6">
              <div className="bg-slate-50 p-4 rounded-2xl border border-slate-100 flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-blue-100 text-[#1D2B83] flex items-center justify-center font-black text-lg">
                  {serviceName.charAt(0)}
                </div>
                <div>
                  <h4 className="font-black text-slate-800 text-sm">{serviceName}</h4>
                  <p className="text-xs font-semibold text-slate-400 mt-0.5">Provider: {providerName}</p>
                </div>
              </div>

              <div className="text-center space-y-2">
                <label className="text-[10px] font-black uppercase tracking-widest text-slate-400 block">Your Rating</label>
                <Rate
                  value={rating}
                  onChange={setRating}
                  className="text-3xl text-amber-400"
                />
              </div>

              <div className="space-y-2">
                <label className="text-[10px] font-black uppercase tracking-widest text-slate-400 block ml-1">Review Comments (Optional)</label>
                <textarea
                  className="w-full rounded-2xl border-2 border-slate-100 p-3.5 text-xs font-medium focus:border-[#1D2B83] outline-none transition-all min-h-[100px]"
                  placeholder="How was your overall service experience?"
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                />
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Customer Side Live Tracking Modal (Matching design image 11) */}
      {trackingModal.open && trackingModal.booking && (() => {
        const b = trackingModal.booking;
        const status = b.status;
        const p = b.provider_id;
        const pName = p?.user_id?.name || "Service Provider";
        const rating = p?.rating;

        // Stage times come from real booking timestamps only — no invented clocks.
        const stageTime = (keys: string[]) => {
          for (const k of keys) {
            const v = (b as any)[k];
            if (v) {
              const d = new Date(v);
              if (!Number.isNaN(d.getTime())) return d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
            }
          }
          return "";
        };

        const timelineStages = [
          { key: 'accepted', label: 'Accepted', time: stageTime(['accepted_at', 'confirmed_at']), isDone: ['confirmed', 'accepted', 'ready_confirmed', 'on_the_way', 'reached', 'arrived', 'waiting_start_otp', 'in_progress', 'waiting_end_otp', 'completed'].includes(status) },
          { key: 'on_the_way', label: 'On the way', time: '', isDone: ['on_the_way', 'reached', 'arrived', 'waiting_start_otp', 'in_progress', 'waiting_end_otp', 'completed'].includes(status) },
          { key: 'reached', label: 'Reached Location', time: stageTime(['reached_at', 'arrived_at']), isDone: ['reached', 'arrived', 'waiting_start_otp', 'in_progress', 'waiting_end_otp', 'completed'].includes(status) },
          { key: 'start_otp', label: 'Start OTP Pending', time: '', isDone: ['in_progress', 'waiting_end_otp', 'completed'].includes(status) },
          { key: 'in_progress', label: 'Service In Progress', time: stageTime(['started_at', 'in_progress_at']), isDone: ['in_progress', 'waiting_end_otp', 'completed'].includes(status) },
          { key: 'end_otp', label: 'End OTP Pending', time: '', isDone: status === 'completed' },
          { key: 'completed', label: 'Completed', time: stageTime(['completed_at', 'service_completed_at']), isDone: status === 'completed' }
        ];

        return (
          <div className="fixed inset-0 z-[100] flex items-center justify-center animate-in fade-in duration-200 p-4">
            <div className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm" onClick={() => setTrackingModal({ open: false, booking: null })} />
            <div className="relative z-10 w-full max-w-sm bg-white rounded-3xl p-6 border border-slate-100 shadow-2xl space-y-5 animate-in zoom-in-95 duration-200">
              
              {/* Header */}
              <div className="flex items-center justify-between pb-2 border-b border-slate-100">
                <h3 className="text-base font-black text-slate-900">Track Booking</h3>
                <span className="px-3 py-1 bg-emerald-50 text-emerald-600 border border-emerald-100 rounded-full text-xs font-bold capitalize">
                  {status.replace(/_/g, ' ')}
                </span>
              </div>

              {/* Provider Info Card */}
              <div className="bg-slate-50 border border-slate-100 rounded-2xl p-4 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-indigo-600 to-blue-700 text-white font-black flex items-center justify-center text-lg shadow-sm">
                    {pName.charAt(0).toUpperCase()}
                  </div>
                  <div>
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Your Provider</span>
                    <h4 className="text-sm font-black text-slate-900 leading-tight">{pName}</h4>
                    <div className="flex items-center gap-1 mt-0.5">
                      <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
                      <span className="text-xs font-bold text-slate-700">{rating != null ? Number(rating).toFixed(1) : "New provider"}</span>
                    </div>
                  </div>
                </div>
                <button type="button"
                  onClick={() => startMaskedCall(b)}
                  disabled={maskedCallBusy}
                  title="Call through the private masked bridge"
                  className="p-2.5 bg-emerald-50 text-emerald-600 rounded-xl hover:bg-emerald-100 transition-all border border-emerald-100 disabled:opacity-60"
                >
                  <Phone className={`h-4 w-4 ${maskedCallBusy ? "animate-pulse" : ""}`} />
                </button>
              </div>

              {/* Active OTP Display inside Track Booking Modal */}
              {(() => {
                const startOtp = (b as any).start_otp || (b.startOtp && b.startOtp.length <= 6 ? b.startOtp : null);
                // No fabricated fallback OTP — if the API has no end OTP yet,
                // the block simply does not render.
                const endOtp = (b as any).completion_otp || (b as any).end_otp || (b.endOtp && b.endOtp.length <= 6 ? b.endOtp : null);

                if (['waiting_start_otp', 'reached', 'arrived'].includes(status) && startOtp) {
                  const digits = String(startOtp).padStart(4, '0').split('');
                  return (
                    <div className="bg-gradient-to-br from-blue-50 to-indigo-50 border border-blue-100 rounded-2xl p-4 text-center space-y-2">
                      <p className="text-xs font-black text-blue-900 uppercase tracking-wider">Share Start OTP</p>
                      <p className="text-[11px] text-blue-600 font-medium">Share this code with provider to begin service</p>
                      <div className="flex items-center justify-center gap-2 pt-1">
                        {digits.map((digit, idx) => (
                          <div key={idx} className="w-10 h-11 bg-white border border-blue-200 rounded-xl flex items-center justify-center text-lg font-black text-blue-900 shadow-xs">
                            {digit}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                }

                if (['in_progress', 'waiting_end_otp', 'service_completed'].includes(status)) {
                  const digits = String(endOtp).padStart(4, '0').split('');
                  return (
                    <div className="bg-gradient-to-br from-purple-50 to-pink-50 border border-purple-100 rounded-2xl p-4 text-center space-y-2">
                      <p className="text-xs font-black text-purple-900 uppercase tracking-wider">Share End / Completion OTP</p>
                      <p className="text-[11px] text-purple-600 font-medium">Share this code with provider to complete service</p>
                      <div className="flex items-center justify-center gap-2 pt-1">
                        {digits.map((digit, idx) => (
                          <div key={idx} className="w-10 h-11 bg-white border border-purple-200 rounded-xl flex items-center justify-center text-lg font-black text-purple-900 shadow-xs">
                            {digit}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                }

                return null;
              })()}

              {/* Vertical Step Progress Timeline */}
              <div className="space-y-4 pl-2 relative before:absolute before:left-[15px] before:top-2 before:bottom-2 before:w-[2px] before:bg-slate-100">
                {timelineStages.map((stage) => (
                  <div key={stage.key} className="flex items-center justify-between relative z-10">
                    <div className="flex items-center gap-3">
                      <div className={`w-5 h-5 rounded-full flex items-center justify-center transition-all ${
                        stage.isDone ? 'bg-emerald-500 text-white shadow-sm ring-4 ring-emerald-50' : 'bg-slate-100 border-2 border-slate-200 text-transparent'
                      }`}>
                        {stage.isDone && <CheckCircle2 className="h-3.5 w-3.5" />}
                      </div>
                      <span className={`text-xs font-bold ${stage.isDone ? 'text-emerald-700' : 'text-slate-400'}`}>
                        {stage.label}
                      </span>
                    </div>
                    {stage.time && (
                      <span className="text-[10px] font-bold text-slate-400">{stage.time}</span>
                    )}
                  </div>
                ))}
              </div>

              {/* Action Button — masked bridge call, never a raw tel: link */}
              <button type="button"
                onClick={() => startMaskedCall(b)}
                disabled={maskedCallBusy}
                className="w-full flex items-center justify-center gap-2 py-3 bg-indigo-50 text-indigo-600 hover:bg-indigo-100 rounded-xl font-bold text-xs uppercase tracking-wider transition-all border border-indigo-100 disabled:opacity-60"
              >
                <Phone className="h-4 w-4" />
                {maskedCallBusy ? "Connecting…" : "Contact Provider"}
              </button>
            </div>
          </div>
        );
      })()}

      <style jsx global>{`
        .premium-modal .ant-modal-content {
          border-radius: 1.5rem;
          padding: 1.5rem;
        }
        .premium-modal .ant-modal-header {
          margin-bottom: 1.5rem;
          border-bottom: none;
        }
        .premium-modal .ant-modal-title {
          font-size: 1.25rem;
        }
        .custom-tabs .ant-tabs-nav::before {
          border-bottom: none;
        }
        .custom-tabs .ant-tabs-tab {
          padding: 12px 24px;
          margin: 0 4px !important;
          border-radius: 16px;
          transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
        }
        .custom-tabs .ant-tabs-tab-active {
          background: #1D2B83 !important;
        }
        .custom-tabs .ant-tabs-tab-active .ant-tabs-tab-btn {
          color: white !important;
          font-weight: 900 !important;
          text-transform: uppercase;
          letter-spacing: 0.1em;
          font-size: 11px;
        }
        .custom-tabs .ant-tabs-tab:not(.ant-tabs-tab-active) .ant-tabs-tab-btn {
          color: #94a3b8 !important;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.1em;
          font-size: 11px;
        }
      `}</style>
      <LiveChatWidget defaultRole="customer" />
    </div>
  );
};

export default BookingHistory;
