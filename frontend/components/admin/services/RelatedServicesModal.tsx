"use client";

import React, { useEffect, useMemo, useState } from 'react';
import { apiClient } from '@/config/api';
import { entityId, serviceName } from '@/utils/entity';
import Modal from '../common/Modal';
import Button from '../common/Button';
import {
  ArrowDown,
  ArrowUp,
  Eye,
  EyeOff,
  Link2,
  Loader2,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';

/**
 * Manages the "You may also need" recommendations for one service.
 *
 * Every action writes immediately (add = full ordered replace, reorder =
 * display_order patches, toggle = is_active patch, remove = delete) so the
 * customer rail never disagrees with what the admin sees. There is no draft
 * state to forget to save.
 */
interface RelatedServicesModalProps {
  isOpen: boolean;
  onClose: () => void;
  service: any;
  onChanged?: () => void;
}

const money = (value: any) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? `₹${n}` : '—';
};

export default function RelatedServicesModal({
  isOpen,
  onClose,
  service,
  onChanged,
}: RelatedServicesModalProps) {
  const serviceId = entityId(service);
  const mainName = serviceName(service) || 'this service';

  const [relations, setRelations] = useState<any[]>([]);
  const [catalog, setCatalog] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  const loadRelations = async () => {
    if (!serviceId) return;
    const { data } = await apiClient.get(`/services/${serviceId}/relations`);
    setRelations(Array.isArray(data) ? data : []);
  };

  useEffect(() => {
    if (!isOpen || !serviceId) return;
    let cancelled = false;

    (async () => {
      setLoading(true);
      setError(null);
      setSearch('');
      try {
        const [relationsRes, catalogRes] = await Promise.all([
          apiClient.get(`/services/${serviceId}/relations`),
          apiClient.get('/services/admin?includeInactive=true&limit=500')
        ]);
        if (cancelled) return;
        setRelations(Array.isArray(relationsRes.data) ? relationsRes.data : []);
        setCatalog(Array.isArray(catalogRes.data) ? catalogRes.data : []);
      } catch (err: any) {
        if (!cancelled) {
          setError(err?.response?.data?.message || 'Could not load related services.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [isOpen, serviceId]);

  const selectedIds = useMemo(
    () => new Set(relations.map((row) => String(row.related_service_id))),
    [relations]
  );

  const candidates = useMemo(() => {
    const term = search.trim().toLowerCase();
    return catalog
      .filter((item) => {
        const id = entityId(item);
        if (!id || id === serviceId) return false;
        if (item.status !== 'active') return false;
        if (selectedIds.has(id)) return false;
        if (!term) return true;
        return `${serviceName(item)} ${item.category_name || item.category?.name || ''}`
          .toLowerCase()
          .includes(term);
      })
      .slice(0, 40);
  }, [catalog, selectedIds, search, serviceId]);

  const runAction = async (key: string, action: () => Promise<any>) => {
    setBusyKey(key);
    setError(null);
    try {
      await action();
      await loadRelations();
      onChanged?.();
    } catch (err: any) {
      setError(err?.response?.data?.message || 'That change could not be saved.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleAdd = (item: any) => {
    const id = entityId(item);
    const payload = [
      ...relations.map((row) => ({
        related_service_id: String(row.related_service_id),
        is_active: row.is_active,
      })),
      { related_service_id: id, is_active: true },
    ];
    return runAction(`add:${id}`, () =>
      apiClient.put(`/services/${serviceId}/relations`, { relations: payload })
    );
  };

  const handleMove = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= relations.length) return;
    const next = [...relations];
    [next[index], next[target]] = [next[target], next[index]];
    const patches = next
      .map((row, position) => ({ row, position }))
      .filter(({ row, position }) => Number(row.display_order) !== position)
      .map(({ row, position }) =>
        apiClient.patch(`/services/${serviceId}/relations/${row.id}`, { display_order: position })
      );
    return runAction(`move:${relations[index].id}`, () => Promise.all(patches));
  };

  const handleToggle = (row: any) =>
    runAction(`toggle:${row.id}`, () =>
      apiClient.patch(`/services/${serviceId}/relations/${row.id}`, { is_active: !row.is_active })
    );

  const handleRemove = (row: any) =>
    runAction(`remove:${row.id}`, () =>
      apiClient.delete(`/services/${serviceId}/relations/${row.id}`)
    );

  const activeCount = relations.filter((row) => row.is_active).length;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Related services"
      size="xl"
      footer={
        <>
          <span className="mr-auto text-[11px] font-bold text-gray-500">
            {relations.length === 0
              ? 'No recommendations configured'
              : `${activeCount} of ${relations.length} active`}
          </span>
          <Button variant="secondary" size="sm" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      <div className="space-y-6">
        <div className="rounded-2xl bg-blue-50/70 border border-blue-100 px-4 py-3">
          <p className="text-[10px] font-black uppercase tracking-widest text-blue-500">Recommending alongside</p>
          <p className="text-sm font-black text-gray-900 mt-0.5">{mainName}</p>
          <p className="text-[11px] font-medium text-gray-500 mt-1">
            Customers see these under &quot;You may also need&quot;. Only active services are shown, and the
            section stays hidden when nothing is active.
          </p>
        </div>

        {error && (
          <div className="rounded-xl border border-red-100 bg-red-50 px-4 py-3 text-[11px] font-bold text-red-600">
            {error}
          </div>
        )}

        {/* Selected recommendations */}
        <section>
          <div className="flex items-center justify-between mb-2">
            <h4 className="text-[10px] font-black uppercase tracking-widest text-gray-400">Order on the details page</h4>
            {loading && <Loader2 size={14} className="animate-spin text-blue-500" />}
          </div>

          {relations.length === 0 && !loading ? (
            <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50/60 px-4 py-8 text-center">
              <Link2 size={22} className="mx-auto text-gray-300" />
              <p className="mt-2 text-xs font-black text-gray-600">Nothing linked yet</p>
              <p className="text-[11px] font-medium text-gray-400">
                Pick a service below to start the recommendation rail.
              </p>
            </div>
          ) : (
            <ul className="space-y-2">
              {relations.map((row, index) => {
                const isBusy = busyKey !== null && busyKey.endsWith(row.id);
                const target = row.related_service;
                const name = target?.service_name || target?.name || 'Service';
                const missing = !target || target.is_deleted;
                return (
                  <li
                    key={row.id}
                    className={`flex items-center gap-3 rounded-2xl border px-3 py-2.5 ${
                      row.is_active ? 'border-gray-100 bg-white' : 'border-gray-100 bg-gray-50/80 opacity-70'
                    }`}
                  >
                    <span className="w-5 text-center text-[10px] font-black text-gray-300">{index + 1}</span>

                    <div className="w-10 h-10 rounded-xl bg-gray-100 border border-gray-200 overflow-hidden shrink-0">
                      {target?.image ? (
                        <img src={target.image} alt="" className="w-full h-full object-cover" />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-gray-300">
                          <Link2 size={16} />
                        </div>
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-black text-gray-900 truncate">{name}</p>
                      <p className="text-[10px] font-bold text-gray-400">
                        {money(target?.base_price)}
                        {missing && <span className="text-red-500"> · service missing or deleted</span>}
                      </p>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button type="button"
                        onClick={() => handleMove(index, -1)}
                        disabled={index === 0 || isBusy}
                        className="p-1.5 rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-700 disabled:opacity-30 disabled:hover:bg-transparent"
                        title="Move up"
                      >
                        <ArrowUp size={14} />
                      </button>
                      <button type="button"
                        onClick={() => handleMove(index, 1)}
                        disabled={index === relations.length - 1 || isBusy}
                        className="p-1.5 rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-700 disabled:opacity-30 disabled:hover:bg-transparent"
                        title="Move down"
                      >
                        <ArrowDown size={14} />
                      </button>
                      <button type="button"
                        onClick={() => handleToggle(row)}
                        disabled={isBusy}
                        className={`p-1.5 rounded-lg transition-colors disabled:opacity-40 ${
                          row.is_active
                            ? 'text-emerald-600 hover:bg-emerald-50'
                            : 'text-gray-400 hover:bg-gray-100'
                        }`}
                        title={row.is_active ? 'Deactivate' : 'Activate'}
                      >
                        {row.is_active ? <Eye size={14} /> : <EyeOff size={14} />}
                      </button>
                      <button type="button"
                        onClick={() => handleRemove(row)}
                        disabled={isBusy}
                        className="p-1.5 rounded-lg text-gray-400 hover:bg-red-50 hover:text-red-500 disabled:opacity-40"
                        title="Remove"
                      >
                        {isBusy ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Picker */}
        <section>
          <h4 className="text-[10px] font-black uppercase tracking-widest text-gray-400 mb-2">Add a service</h4>
          <div className="relative mb-3">
            <Search size={14} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" />
            <input aria-label="Search active catalog services"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search active catalog services"
              className="w-full pl-10 pr-3 py-2.5 rounded-xl border border-gray-100 bg-white text-[11px] font-bold text-gray-700 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200"
            />
          </div>

          <div className="max-h-64 overflow-y-auto custom-scrollbar rounded-2xl border border-gray-100 divide-y divide-gray-50">
            {candidates.length === 0 ? (
              <p className="px-4 py-6 text-center text-[11px] font-bold text-gray-400">
                {catalog.length === 0 ? 'No services in the catalog yet.' : 'No matching service left to add.'}
              </p>
            ) : (
              candidates.map((item) => {
                const id = entityId(item);
                const isBusy = busyKey === `add:${id}`;
                return (
                  <button type="button"
                    key={id}
                    onClick={() => handleAdd(item)}
                    disabled={busyKey !== null}
                    className="w-full flex items-center gap-3 px-3 py-2.5 text-left hover:bg-blue-50/60 transition-colors disabled:opacity-50"
                  >
                    <div className="w-9 h-9 rounded-lg bg-gray-100 border border-gray-200 overflow-hidden shrink-0">
                      {item.image ? (
                        <img src={item.image} alt="" className="w-full h-full object-cover" />
                      ) : null}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-black text-gray-900 truncate">{serviceName(item)}</p>
                      <p className="text-[10px] font-bold text-gray-400 truncate">
                        {item.category_name || item.category?.name || 'Uncategorised'} · {money(item.base_price)}
                      </p>
                    </div>
                    {isBusy ? (
                      <Loader2 size={14} className="animate-spin text-blue-500" />
                    ) : (
                      <Plus size={14} className="text-blue-500" />
                    )}
                  </button>
                );
              })
            )}
          </div>
        </section>
      </div>
    </Modal>
  );
}
