'use client';

import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  BarChart3,
  Download,
  Award,
  Layers,
  Calendar,
} from 'lucide-react';
import { formatINR, getTodayString } from '@/lib/utils';
import { useToast } from '@/components/ToastContext';
import { csvCell } from '@/lib/not-served';
import LoadError, { loadFailedMessage } from '@/components/LoadError';
import {
  buildReportQueryString,
  detectReportPreset,
  formatReportPeriodLabel,
  presetDateRange,
  reportCsvFilename,
  type ReportPreset,
} from '@/lib/reports-filter';

function formatTodayMealsOrders(today: any): string {
  const parts: string[] = [];
  const meals = Number(today?.studentMealsCount || 0);
  const extras = Number(today?.extrasCount || 0);
  const teacherMeals = Number(today?.teacherMealsCount || 0);
  const orders = Number(today?.ordersCount || 0);

  parts.push(`${meals} ${meals === 1 ? 'meal' : 'meals'}`);
  if (extras > 0) parts.push(`${extras} ${extras === 1 ? 'extra' : 'extras'}`);
  if (teacherMeals > 0) parts.push(`${teacherMeals} teacher ${teacherMeals === 1 ? 'meal' : 'meals'}`);
  parts.push(`${orders} ${orders === 1 ? 'order' : 'orders'}`);
  return parts.join(' · ');
}

function ReportsContent() {
  const { showToast } = useToast();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const todayIst = getTodayString();
  const urlFrom = searchParams.get('from')?.trim() || null;
  const urlTo = searchParams.get('to')?.trim() || null;
  const activePreset = detectReportPreset(urlFrom, urlTo, todayIst);

  // Track which picker panel is expanded (Pick a date or Custom range).
  const [openPicker, setOpenPicker] = useState<'single' | 'custom' | null>(
    activePreset === 'single' ? 'single' : activePreset === 'custom' ? 'custom' : null
  );
  const [singleDate, setSingleDate] = useState(urlFrom && urlFrom === urlTo ? urlFrom : todayIst);
  const [customFrom, setCustomFrom] = useState(urlFrom || todayIst);
  const [customTo, setCustomTo] = useState(urlTo || todayIst);
  const [filterError, setFilterError] = useState('');

  const [reports, setReports] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState('');

  // Keep local picker state aligned when URL changes (e.g. refresh / back button).
  useEffect(() => {
    if (activePreset === 'single' && urlFrom) {
      setSingleDate(urlFrom);
      setOpenPicker('single');
    } else if (activePreset === 'custom') {
      if (urlFrom) setCustomFrom(urlFrom);
      if (urlTo) setCustomTo(urlTo);
      setOpenPicker('custom');
    } else {
      setOpenPicker(null);
    }
    setFilterError('');
  }, [activePreset, urlFrom, urlTo]);

  const fetchReports = useCallback(async (from: string | null, to: string | null, isInitial: boolean) => {
    if (isInitial) setLoading(true);
    else setRefreshing(true);
    try {
      const qs = buildReportQueryString(from, to);
      const res = await fetch(`/api/admin/reports${qs}`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setLoadError(body.error || loadFailedMessage('reports', res.status));
        return;
      }
      setLoadError('');
      const data = await res.json();
      setReports(data);
    } catch (err) {
      setLoadError(loadFailedMessage('reports'));
      console.error('Failed to fetch reports:', err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchReports(urlFrom, urlTo, reports === null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlFrom, urlTo, fetchReports]);

  const applyRange = (from: string | null, to: string | null) => {
    setFilterError('');
    const qs = buildReportQueryString(from, to);
    router.replace(`${pathname}${qs}`, { scroll: false });
  };

  const handlePresetClick = (preset: ReportPreset) => {
    setFilterError('');
    if (preset === 'single') {
      setOpenPicker('single');
      return;
    }
    if (preset === 'custom') {
      setOpenPicker('custom');
      return;
    }
    setOpenPicker(null);
    const range = presetDateRange(preset, todayIst);
    applyRange(range.from, range.to);
  };

  const handleSingleDateChange = (value: string) => {
    setSingleDate(value);
    if (value) {
      applyRange(value, value);
    }
  };

  const handleApplyCustomRange = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customFrom || !customTo) {
      setFilterError('Choose both From and To dates.');
      return;
    }
    if (customFrom > customTo) {
      setFilterError('From date must be on or before To date.');
      return;
    }
    applyRange(customFrom, customTo);
  };

  const handleExportCSV = () => {
    const studentRows = reports?.exportRows || [];
    const teacherRows = reports?.teacherExportRows || [];
    if (studentRows.length === 0 && teacherRows.length === 0) {
      showToast('No report rows to export', 'error');
      return;
    }

    const headers = [
      'Order ID',
      'Date',
      'Parent Name',
      'Parent Phone',
      'Student Name',
      'Class',
      'Division',
      'Meal Name',
      'Quantity',
      'Unit Price (INR)',
      'Total Price (INR)',
      'Status',
    ];

    // Every cell quoted and escaped, and formulas neutralised (lib/not-served.ts csvCell): names are
    // typed by parents. Downloaded as a Blob so characters like '#' never cut the file short.
    const rows = studentRows.map((r: any) => [
      r.orderId,
      r.date,
      r.parentName,
      r.parentPhone,
      r.studentName,
      r.studentClass,
      r.division,
      `${r.mealName}${r.itemType === 'Extra' ? ' (extra)' : ''}`,
      r.quantity,
      r.unitPrice,
      r.totalPrice,
      r.orderStatus,
    ]);

    const lines = [headers, ...rows];
    if (teacherRows.length > 0) {
      lines.push([]);
      lines.push(['Teacher Orders']);
      lines.push([
        'Order ID',
        'Date',
        'Teacher Name',
        'Teacher Phone',
        'Meal Name',
        'Quantity',
        'Unit Price (INR)',
        'Total Price (INR)',
        'Status',
      ]);
      for (const t of teacherRows) {
        lines.push([
          t.orderId,
          t.date,
          t.teacherName,
          t.teacherPhone,
          t.mealName,
          t.quantity,
          t.unitPrice,
          t.totalPrice,
          t.orderStatus,
        ]);
      }
    }

    const csvContent = lines.map((cells) => cells.map(csvCell).join(',')).join('\r\n') + '\r\n';
    const url = URL.createObjectURL(new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = reports?.filter?.csvFilename || reportCsvFilename(urlFrom, urlTo);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Report exported.', 'success');
  };

  if (loading) {
    return (
      <div className="min-h-[70vh] flex items-center justify-center">
        <div className="w-8 h-8 border-4 border-purple-600 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (loadError && !reports) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-10">
        <LoadError message={loadError} onRetry={() => fetchReports(urlFrom, urlTo, true)} />
      </div>
    );
  }

  const todayStats = reports?.today;
  const summary = reports?.summary;
  const periodLabel = reports?.filter?.label || formatReportPeriodLabel(urlFrom, urlTo);
  const maxMealCount = reports?.mostOrderedMeals?.[0]?.count || 1;
  const maxClassCount = reports?.ordersByClass?.[0]?.count || 1;

  const presetButtons: Array<{ id: ReportPreset; label: string }> = [
    { id: 'all', label: 'All time' },
    { id: 'today', label: 'Today' },
    { id: 'yesterday', label: 'Yesterday' },
    { id: 'week', label: 'This week' },
    { id: 'month', label: 'This month' },
    { id: 'single', label: 'Pick a date' },
    { id: 'custom', label: 'Custom range' },
  ];

  const isPresetActive = (id: ReportPreset) => {
    if (openPicker === 'single') return id === 'single';
    if (openPicker === 'custom') return id === 'custom';
    return activePreset === id;
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 space-y-6 sm:space-y-8 overflow-x-clip">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200">
        <div className="min-w-0">
          <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight flex items-center gap-2.5">
            <BarChart3 className="w-7 h-7 text-purple-600 shrink-0" />
            <span className="break-words">Sales & Operations Reports</span>
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 mt-1">
            Sales by dish, class and date (by meal date, IST).
          </p>
        </div>

        <button
          type="button"
          onClick={handleExportCSV}
          className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white rounded-xl text-xs font-bold shadow-md shadow-emerald-600/20 transition-all self-start sm:self-auto"
        >
          <Download className="w-4 h-4 shrink-0" />
          <span>Export All Data (CSV)</span>
        </button>
      </div>

      {/* Today's Revenue Card (always IST today, independent of filter) */}
      <div className="bg-gradient-to-br from-emerald-600 to-teal-700 text-white rounded-3xl p-5 sm:p-6 shadow-sm flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="space-y-1 min-w-0">
          <p className="text-xs font-bold uppercase tracking-wider text-emerald-100">
            Today&apos;s revenue
          </p>
          <p className="text-3xl sm:text-4xl font-black tabular-nums">
            {formatINR(todayStats?.totalRevenue || 0)}
          </p>
          <p className="text-sm font-semibold text-emerald-50">
            {formatTodayMealsOrders(todayStats)}
          </p>
        </div>
        <div className="text-xs sm:text-right text-emerald-100 space-y-0.5 shrink-0">
          <p className="font-bold text-white">
            {formatReportPeriodLabel(todayStats?.date || todayIst, todayStats?.date || todayIst)}
          </p>
          <p>By meal date (IST)</p>
          {Number(todayStats?.refundedAmount || 0) > 0 && (
            <p className="text-emerald-100">
              Refunded today: {formatINR(todayStats.refundedAmount)} (excluded)
            </p>
          )}
        </div>
      </div>

      {/* Date Filter Bar */}
      <div className="bg-white rounded-3xl border border-slate-200 shadow-xs p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Date filter">
          {presetButtons.map((btn) => {
            const active = isPresetActive(btn.id);
            return (
              <button
                key={btn.id}
                type="button"
                aria-pressed={active}
                onClick={() => handlePresetClick(btn.id)}
                className={`min-h-[40px] px-3.5 rounded-xl text-xs sm:text-sm font-bold border transition-colors ${
                  active
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                }`}
              >
                {btn.label}
              </button>
            );
          })}
        </div>

        {openPicker === 'single' && (
          <div className="flex flex-col sm:flex-row sm:items-end gap-3 pt-2 border-t border-slate-100">
            <label className="flex flex-col gap-1 text-xs font-bold text-slate-600">
              <span>Date (meal date)</span>
              <input
                type="date"
                value={singleDate}
                onChange={(e) => handleSingleDateChange(e.target.value)}
                className="min-h-[44px] px-3 rounded-xl border border-slate-300 bg-white text-base text-slate-900 focus:outline-none focus:ring-2 focus:ring-purple-500"
              />
            </label>
          </div>
        )}

        {openPicker === 'custom' && (
          <form
            onSubmit={handleApplyCustomRange}
            className="flex flex-col sm:flex-row sm:items-end gap-3 pt-2 border-t border-slate-100"
          >
            <label className="flex flex-col gap-1 text-xs font-bold text-slate-600">
              <span>From</span>
              <input
                type="date"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                className="min-h-[44px] px-3 rounded-xl border border-slate-300 bg-white text-base text-slate-900 focus:outline-none focus:ring-2 focus:ring-purple-500"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs font-bold text-slate-600">
              <span>To</span>
              <input
                type="date"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
                className="min-h-[44px] px-3 rounded-xl border border-slate-300 bg-white text-base text-slate-900 focus:outline-none focus:ring-2 focus:ring-purple-500"
              />
            </label>
            <button
              type="submit"
              className="min-h-[44px] px-5 rounded-xl bg-purple-600 hover:bg-purple-700 text-white text-sm font-bold self-start sm:self-end"
            >
              Apply
            </button>
          </form>
        )}

        {filterError && (
          <p role="alert" className="text-xs font-semibold text-rose-700">
            {filterError}
          </p>
        )}

        {loadError && reports && (
          <p role="alert" className="text-xs font-semibold text-rose-700">
            {loadError}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs sm:text-sm text-slate-600">
          <p className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
            <Calendar className="w-4 h-4 text-purple-600 shrink-0" />
            <span>Showing: {periodLabel}</span>
            <span className="text-slate-400 font-normal">(by meal date)</span>
          </p>
          {refreshing && <span className="text-xs font-semibold text-purple-600">Updating…</span>}
        </div>
      </div>

      {/* KPI Overview Strip */}
      <div className={`grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-6 ${refreshing ? 'opacity-60 transition-opacity' : ''}`}>
        <div className="bg-white p-5 rounded-3xl border border-slate-100 shadow-xs space-y-1">
          <p className="text-xs font-bold text-slate-400 uppercase tracking-wider">Total Revenue</p>
          <p className="text-3xl font-black text-emerald-700 tabular-nums">
            {formatINR(summary?.totalRevenue || 0)}
          </p>
          <p className="text-[11px] text-slate-400">
            Paid orders (by meal date)
            {summary?.teacherRevenue ? `, incl. ${formatINR(summary.teacherRevenue)} teacher` : ''}
          </p>
        </div>

        <div className="bg-white p-5 rounded-3xl border border-slate-100 shadow-xs space-y-1">
          <p className="text-xs font-bold text-slate-400 uppercase tracking-wider">Total Meals Sold</p>
          <p className="text-3xl font-black text-amber-600 tabular-nums">
            {summary?.totalMealsSold || 0}
          </p>
          <p className="text-[11px] text-slate-400">
            Brunch portions
            {summary?.totalExtrasSold ? ` · plus ${summary.totalExtrasSold} extras` : ''}
            {summary?.totalTeacherMealsSold ? ` · ${summary.totalTeacherMealsSold} teacher` : ''}
          </p>
        </div>

        <div className="bg-white p-5 rounded-3xl border border-slate-100 shadow-xs space-y-1">
          <p className="text-xs font-bold text-slate-400 uppercase tracking-wider">Total Orders</p>
          <p className="text-3xl font-black text-purple-700 tabular-nums">
            {summary?.totalOrders || 0}
          </p>
          <p className="text-[11px] text-slate-400">
            {summary?.teacherOrders
              ? `${summary.studentOrders} student · ${summary.teacherOrders} teacher`
              : 'Unique checkouts'}
          </p>
        </div>

        <div className="bg-white p-5 rounded-3xl border border-slate-100 shadow-xs space-y-1">
          <p className="text-xs font-bold text-slate-400 uppercase tracking-wider">Students Catered</p>
          <p className="text-3xl font-black text-blue-600 tabular-nums">
            {summary?.uniqueStudents || 0}
          </p>
          <p className="text-[11px] text-slate-400">Distinct active students</p>
        </div>
      </div>

      {/* Revenue Breakdown for the Chosen Period */}
      <div className={`bg-white rounded-3xl p-5 sm:p-6 border border-slate-100 shadow-sm space-y-4 ${refreshing ? 'opacity-60 transition-opacity' : ''}`}>
        <div>
          <h2 className="text-base font-extrabold text-slate-900">Revenue Breakdown</h2>
          <p className="text-xs text-slate-500">
            {periodLabel} · paid, not-cancelled orders only (by meal date, IST)
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="rounded-2xl border border-slate-100 bg-slate-50 p-4 space-y-0.5">
            <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wide">Brunch revenue</p>
            <p className="text-xl font-black text-slate-900 tabular-nums">
              {formatINR(summary?.brunchRevenue || 0)}
            </p>
          </div>
          <div className="rounded-2xl border border-slate-100 bg-slate-50 p-4 space-y-0.5">
            <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wide">Extras revenue</p>
            <p className="text-xl font-black text-slate-900 tabular-nums">
              {formatINR(summary?.extrasRevenue || 0)}
            </p>
          </div>
          <div className="rounded-2xl border border-indigo-100 bg-indigo-50/60 p-4 space-y-0.5">
            <p className="text-[11px] font-bold text-indigo-700 uppercase tracking-wide">Teacher orders revenue</p>
            <p className="text-xl font-black text-indigo-900 tabular-nums">
              {formatINR(summary?.teacherRevenue || 0)}
            </p>
          </div>
          <div className="rounded-2xl border border-rose-100 bg-rose-50/70 p-4 space-y-0.5">
            <p className="text-[11px] font-bold text-rose-700 uppercase tracking-wide">Refunded amount</p>
            <p className="text-xl font-black text-rose-800 tabular-nums">
              {formatINR(summary?.refundedAmount || 0)}
            </p>
            <p className="text-[10px] text-rose-600">Excluded from revenue</p>
          </div>
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 space-y-0.5">
            <p className="text-[11px] font-bold text-emerald-800 uppercase tracking-wide">Total revenue</p>
            <p className="text-xl font-black text-emerald-800 tabular-nums">
              {formatINR(summary?.totalRevenue || 0)}
            </p>
            <p className="text-[10px] text-emerald-700">Brunch + Extras + Teacher</p>
          </div>
        </div>
      </div>

      {reports?.mostOrderedExtras?.length > 0 && (
        <div className="bg-white rounded-3xl p-5 border border-slate-100 shadow-sm space-y-2">
          <h3 className="text-base font-extrabold text-slate-900">Extras sold</h3>
          <ul className="divide-y divide-slate-100">
            {reports.mostOrderedExtras.map((e: any) => (
              <li key={e.mealId} className="py-2 flex items-center justify-between gap-3 text-sm">
                <span className="font-bold text-slate-800 break-words min-w-0">{e.mealName}</span>
                <span className="text-slate-600 shrink-0 tabular-nums">
                  {e.count} · {formatINR(e.revenue)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Visual Analytics Grid */}
      <div className={`grid grid-cols-1 lg:grid-cols-12 gap-6 sm:gap-8 items-start ${refreshing ? 'opacity-60 transition-opacity' : ''}`}>
        {/* Most Ordered Meals Ranking (Progress Bars) */}
        <div className="lg:col-span-6 bg-white rounded-3xl p-5 sm:p-6 border border-slate-100 shadow-sm space-y-6">
          <div>
            <h3 className="text-base font-extrabold text-slate-900 flex items-center gap-2">
              <Award className="w-5 h-5 text-amber-500 shrink-0" />
              <span>Most Ordered Meals (Rankings)</span>
            </h3>
            <p className="text-xs text-slate-500">Sorted by quantity ordered</p>
          </div>

          {reports?.mostOrderedMeals?.length > 0 ? (
            <div className="space-y-4">
              {reports.mostOrderedMeals.map((m: any, idx: number) => {
                const percentage = Math.round((m.count / maxMealCount) * 100);
                return (
                  <div key={m.mealId} className="space-y-1.5">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs">
                      <span className="font-bold text-slate-800 flex items-center gap-2 min-w-0 break-words">
                        <span className="w-5 h-5 shrink-0 rounded-full bg-slate-100 text-slate-600 font-mono text-[10px] flex items-center justify-center font-bold">
                          #{idx + 1}
                        </span>
                        <span className="break-words min-w-0">{m.mealName}</span>
                      </span>
                      <div className="text-right shrink-0 tabular-nums">
                        <span className="font-extrabold text-slate-900">{m.count} meals</span>
                        <span className="text-slate-400 text-[10px] ml-1.5">({formatINR(m.revenue)})</span>
                      </div>
                    </div>
                    <div className="w-full bg-slate-100 rounded-full h-2.5 overflow-hidden">
                      <div
                        className="bg-gradient-to-r from-amber-500 to-orange-500 h-2.5 rounded-full transition-all duration-500"
                        style={{ width: `${percentage}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-sm text-slate-500">No student meals in this period.</p>
          )}
        </div>

        {/* Orders by Classroom (Class Distribution) */}
        <div className="lg:col-span-6 bg-white rounded-3xl p-5 sm:p-6 border border-slate-100 shadow-sm space-y-6">
          <div>
            <h3 className="text-base font-extrabold text-slate-900 flex items-center gap-2">
              <Layers className="w-5 h-5 text-purple-600 shrink-0" />
              <span>Orders by Grade / Class</span>
            </h3>
          </div>

          {reports?.ordersByClass?.length > 0 ? (
            <div className="space-y-4">
              {reports.ordersByClass.map((c: any) => {
                const percentage = Math.round((c.count / maxClassCount) * 100);
                return (
                  <div key={c.name} className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-bold text-slate-800 break-words min-w-0">{c.name}</span>
                      <span className="font-extrabold text-purple-700 shrink-0 tabular-nums">{c.count} portions</span>
                    </div>
                    <div className="w-full bg-slate-100 rounded-full h-2.5 overflow-hidden">
                      <div
                        className="bg-gradient-to-r from-purple-500 to-indigo-500 h-2.5 rounded-full transition-all duration-500"
                        style={{ width: `${percentage}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-sm text-slate-500">No class orders in this period.</p>
          )}
        </div>
      </div>

      {/* Daily Revenue Breakdown Table */}
      <div className={`bg-white rounded-3xl border border-slate-100 shadow-sm overflow-hidden p-5 sm:p-6 space-y-4 ${refreshing ? 'opacity-60 transition-opacity' : ''}`}>
        <div>
          <h3 className="text-base font-extrabold text-slate-900">Revenue & Sales by Date</h3>
          <p className="text-xs text-slate-500">By meal date (IST)</p>
        </div>

        {reports?.revenueByDate?.length > 0 ? (
          <div className="overflow-x-auto -mx-5 px-5 sm:mx-0 sm:px-0">
            <table className="w-full text-left text-xs min-w-[320px]">
              <thead className="bg-slate-50 border-b border-slate-100 text-slate-400 uppercase font-bold text-[10px]">
                <tr>
                  <th className="py-3 px-3 sm:px-4">Date</th>
                  <th className="py-3 px-3 sm:px-4 text-center">Meals Ordered</th>
                  <th className="py-3 px-3 sm:px-4 text-center">Unique Orders</th>
                  <th className="py-3 px-3 sm:px-4 text-right">Daily Revenue</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {reports.revenueByDate.map((r: any) => (
                  <tr key={r.date} className="hover:bg-slate-50/50">
                    <td className="py-3 px-3 sm:px-4 font-bold text-slate-900 whitespace-nowrap">
                      {formatReportPeriodLabel(r.date, r.date)}
                    </td>
                    <td className="py-3 px-3 sm:px-4 text-center font-bold text-amber-700 tabular-nums">
                      {r.mealsCount}
                      {r.teacherMealsCount > 0 && (
                        <span className="block text-[10px] font-medium text-slate-400">
                          +{r.teacherMealsCount} teacher
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-3 sm:px-4 text-center text-slate-600 tabular-nums">
                      {r.ordersCount}
                    </td>
                    <td className="py-3 px-3 sm:px-4 text-right font-extrabold text-emerald-700 tabular-nums whitespace-nowrap">
                      {formatINR(r.revenue)}
                      {(r.extrasRevenue > 0 || r.teacherRevenue > 0) && (
                        <span className="block text-[10px] font-medium text-slate-400">
                          {[
                            r.brunchRevenue > 0 ? `${formatINR(r.brunchRevenue)} brunch` : null,
                            r.extrasRevenue > 0 ? `${formatINR(r.extrasRevenue)} extras` : null,
                            r.teacherRevenue > 0 ? `${formatINR(r.teacherRevenue)} teacher` : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-sm text-slate-500">No paid sales in this period.</p>
        )}
      </div>
    </div>
  );
}

export default function AdminReportsPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-[70vh] flex items-center justify-center">
          <div className="w-8 h-8 border-4 border-purple-600 border-t-transparent rounded-full animate-spin" />
        </div>
      }
    >
      <ReportsContent />
    </Suspense>
  );
}
