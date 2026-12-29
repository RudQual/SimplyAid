import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { AlarmClock, ArrowRightLeft, CalendarClock, CheckCircle2, Download, Info, Siren } from 'lucide-react';
import useAsync from '../hooks/useAsync';
import { getDepartments, getRestockPlan, transferBoxItem } from '../services/api';
import { useAuth } from '../contexts/AuthContext';
import { EmptyState, ErrorState, PageHeader, SearchInput, SkeletonRows, StatCard, StatusBadge, Tabs, useConfirm } from '../components/ui';
import { errorMessage, formatNumber, labelize, saveBlob } from '../utils/format';

const LEAD_DAYS = [3, 7, 14, 30];
const COVER_DAYS = [30, 60, 90];
const URGENCY = {
  now: { tone: 'critical', label: 'Order now' },
  soon: { tone: 'warning', label: 'Order this week' },
  plan: { tone: 'info', label: 'Plan' }
};
const METHOD_LABELS = {
  moving_average: '4-week average',
  exponential_smoothing: 'Weighted average (recent days count more)',
  croston: 'Croston (for rarely used items)'
};

// Nothing to buy when other kits can give enough
const urgencyLabel = (value, buy) => (buy ? URGENCY[value].label : URGENCY[value].label.replace('Order', 'Move'));
const UrgencyBadge = ({ value, buy }) => <StatusBadge value={URGENCY[value].tone} label={urgencyLabel(value, buy)} />;

const whenLabel = (days) => {
  if (days === 0) return 'Already below the minimum';
  return `Below the minimum in ${days} day${days === 1 ? '' : 's'}`;
};

// A cell that starts with = + - or @ would run as a formula in Excel
const csvCell = (value) => {
  const text = String(value ?? '');
  return `"${(typeof value === 'string' && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
};
const saveCsv = (name, header, rows) => saveBlob(
  new Blob([`\uFEFF${[header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}`], { type: 'text/csv;charset=utf-8' }),
  `${name}-${new Date().toISOString().slice(0, 10)}.csv`
);

const HowItWorks = ({ plan }) => (
  <div className="card mt-16">
    <h3 className="card-title">How these numbers are made</h3>
    {!plan.enoughHistory && (
      <p className="small mt-16">There are only {plan.historyDays} days of stock history. Forecasts start after 28 days; until then, kits are only filled up to their required quantity.</p>
    )}
    {plan.enoughHistory && (
      <>
        <p className="small mt-16">
          Based on {plan.historyDays} days of recorded use. An order covers the expected use until it arrives and for {plan.coverDays} days after,
          a safety margin, and the required quantity that must always stay in the kit.
        </p>
        {plan.method.tested && (
          <>
            <p className="small mt-16">Each method was tested on your own past data. The error is how far a two-week forecast was off, per item.</p>
            <div className="table-container mt-16">
              <table className="data-table">
                <thead><tr><th>Method</th><th className="num">Typical error (units)</th><th /></tr></thead>
                <tbody>
                  {plan.method.results.map((r) => (
                    <tr key={r.name}>
                      <td>{METHOD_LABELS[r.name] || labelize(r.name)}</td>
                      <td className="num">{r.error.toFixed(2)}</td>
                      <td>{r.name === plan.method.name && <StatusBadge value="success" label="In use" />}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="small mt-16">Another method replaces the 4-week average only if it is at least 5% better.</p>
          </>
        )}
      </>
    )}
  </div>
);

const Restock = () => {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const confirm = useConfirm();
  const [moving, setMoving] = useState(false);
  const view = params.get('view') === 'items' ? 'items' : 'kits';
  const filters = {
    leadDays: Number(params.get('leadDays')) || 7,
    coverDays: Number(params.get('coverDays')) || 30,
    department: params.get('department') || undefined
  };
  const setParam = (key, value) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    setParams(next, { replace: true });
  };

  const { data: plan, loading, error, reload } = useAsync(
    () => getRestockPlan(filters), [filters.leadDays, filters.coverDays, filters.department], { select: (r) => r.data.data }
  );
  const isManager = user?.role === 'manager';
  const depts = useAsync(() => getDepartments(), [], { immediate: !isManager });

  const wanted = search.trim().toLowerCase();
  const matches = (...texts) => texts.some((t) => (t || '').toLowerCase().includes(wanted));
  const orders = (plan?.suggestions || []).filter((s) => matches(s.item.name, s.kit.boxId, s.kit.location));
  const purchases = (plan?.purchaseList || []).filter((p) => matches(p.item.name));
  const rows = view === 'kits' ? orders : purchases;

  const move = async (s, { from, quantity }) => {
    const ok = await confirm({
      title: `Move ${quantity} ${s.item.name}?`,
      message: `From ${from.boxId} (${from.location}) to ${s.kit.boxId} (${s.kit.location}). Confirm when you carry them over: both kits change right away.`,
      confirmLabel: 'Move'
    });
    if (!ok) return;
    setMoving(true);
    try {
      const res = await transferBoxItem(from._id, s.item._id, { to: s.kit._id, quantity, reason: 'Restock plan' });
      toast.success(res.data.message);
    } catch (err) {
      toast.error(errorMessage(err, 'Could not move the units'));
    }
    setMoving(false);
    reload();
  };

  const exportCsv = () => (view === 'kits'
    ? saveCsv('restock-by-kit', ['Kit', 'Location', 'Item', 'Missing', 'Move from other kits', 'Buy', 'Unit', 'Usable now', 'Required', 'Urgency'],
      orders.map((s) => [s.kit.boxId, s.kit.location, s.item.name, s.quantity, s.moves.map((m) => `${m.quantity} from ${m.from.boxId}`).join(', '), s.buy, s.item.unit, s.usable, s.required, urgencyLabel(s.urgency, s.buy)]))
    : saveCsv('purchase-list', ['Item', 'Order', 'Unit', 'Kits', 'Urgency'],
      purchases.map((p) => [p.item.name, p.quantity, p.item.unit, p.kits, URGENCY[p.urgency].label])));

  return (
    <div className="page-content">
      <PageHeader
        title="Restock planning"
        subtitle="What to order before a kit falls below its required quantity, based on past use and expiry dates."
        actions={<button className="btn btn-secondary" onClick={exportCsv} disabled={!rows.length}><Download size={15} /> Export</button>}
      />

      <div className="stat-grid">
        <StatCard label="Order now" value={plan?.summary.now ?? '—'} icon={Siren} tone="red" loading={loading} meta="already below the minimum" />
        <StatCard label="Order this week" value={plan?.summary.soon ?? '—'} icon={AlarmClock} tone="amber" loading={loading} meta="short before a delivery could arrive" />
        <StatCard label="Plan" value={plan?.summary.plan ?? '—'} icon={CalendarClock} tone="blue" loading={loading} meta="short soon after that" />
      </div>

      <Tabs value={view} onChange={(v) => setParam('view', v === 'items' ? v : '')} tabs={[{ value: 'kits', label: 'By kit' }, { value: 'items', label: 'Purchase list' }]} />

      <div className="card card-flush">
        <div className="toolbar">
          <SearchInput value={search} onChange={setSearch} placeholder={view === 'kits' ? 'Search item or kit…' : 'Search item…'} />
          <select value={filters.leadDays} onChange={(e) => setParam('leadDays', e.target.value)} aria-label="Delivery time">
            {LEAD_DAYS.map((d) => <option key={d} value={d}>Delivery takes {d} days</option>)}
          </select>
          <select value={filters.coverDays} onChange={(e) => setParam('coverDays', e.target.value)} aria-label="How long an order should last">
            {COVER_DAYS.map((d) => <option key={d} value={d}>Order for {d} days</option>)}
          </select>
          {!isManager && (
            <select value={filters.department || ''} onChange={(e) => setParam('department', e.target.value)} aria-label="Department">
              <option value="">All departments</option>
              {(depts.data?.data || []).map((d) => <option key={d._id} value={d._id}>{d.name}</option>)}
            </select>
          )}
        </div>
        {loading && !plan && <SkeletonRows rows={8} cols={5} />}
        {error && <ErrorState error={error} onRetry={reload} />}
        {plan && !error && rows.length === 0 && (
          <EmptyState icon={CheckCircle2} title={wanted ? 'No matches' : 'Nothing to order'} description={wanted ? 'Try another search.' : 'Every kit has enough for the coming weeks.'} />
        )}
        {rows.length > 0 && view === 'kits' && (
          <div className="table-container">
            <table className="data-table">
              <thead><tr><th>Item</th><th>Kit</th><th className="num">Buy</th><th>Move from</th><th className="num">Usable / required</th><th className="num hide-sm">Used per month</th><th>Why</th></tr></thead>
              <tbody>
                {orders.map((s) => (
                  <tr key={`${s.kit._id}-${s.item._id}`}>
                    <td><div className="cell-primary">{s.item.name}</div><div className="cell-sub">{labelize(s.item.category)}</div></td>
                    <td><Link to={`/kits/${s.kit._id}`} className="strong">{s.kit.boxId}</Link><div className="cell-sub">{s.kit.location}</div></td>
                    <td className="num"><strong>{formatNumber(s.buy)}</strong><div className="cell-sub">{s.moves.length ? `of ${formatNumber(s.quantity)} ${s.item.unit}` : s.item.unit}</div></td>
                    <td>
                      {s.moves.map((m) => (
                        <button key={m.from._id} className="btn btn-secondary btn-xs" onClick={() => move(s, m)} disabled={moving} title={m.from.location}>
                          <ArrowRightLeft size={14} /> {m.quantity} from {m.from.boxId}
                        </button>
                      ))}
                      {!s.moves.length && <span className="faint">—</span>}
                    </td>
                    <td className="num">{s.usable} / {s.required}</td>
                    <td className="num hide-sm">{s.usedPerMonth}</td>
                    <td>
                      <UrgencyBadge value={s.urgency} buy={s.buy} />
                      <div className="cell-sub">{whenLabel(s.belowMinimumIn)}{s.expiringUnused > 0 && ` · ${s.expiringUnused} will expire unused`}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {rows.length > 0 && view === 'items' && (
          <div className="table-container">
            <table className="data-table">
              <thead><tr><th>Item</th><th className="num">Order</th><th className="num">For kits</th><th>Urgency</th></tr></thead>
              <tbody>
                {purchases.map((p) => (
                  <tr key={p.item._id}>
                    <td><div className="cell-primary">{p.item.name}</div><div className="cell-sub">{labelize(p.item.category)}</div></td>
                    <td className="num"><strong>{formatNumber(p.quantity)}</strong> {p.item.unit}</td>
                    <td className="num">{p.kits}</td>
                    <td><UrgencyBadge value={p.urgency} buy={p.quantity} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {plan && <HowItWorks plan={plan} />}
      <div className="alert alert-info mt-16"><Info size={17} /><div className="small">These are suggestions. Nothing is ordered automatically, and a large accident can use more than any forecast expects.</div></div>
    </div>
  );
};

export default Restock;
