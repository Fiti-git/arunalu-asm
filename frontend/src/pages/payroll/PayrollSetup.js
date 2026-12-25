import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Box, Typography, Button, TextField, Alert, Chip, Dialog, DialogTitle,
  DialogContent, DialogActions, Switch, FormControlLabel, IconButton, Tooltip,
  CircularProgress, Tabs, Tab, MenuItem, Badge, Paper, Stack, Divider, Snackbar,
} from '@mui/material';
import AddIcon from '@mui/icons-material/Add';
import EditIcon from '@mui/icons-material/EditOutlined';
import DeleteIcon from '@mui/icons-material/DeleteOutline';
import RefreshIcon from '@mui/icons-material/Refresh';
import SaveIcon from '@mui/icons-material/SaveOutlined';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutline';
import api from 'utils/api';
import { PageHeader, DataTable, applyClientFilters } from 'components/ui';

/* ───────────────────────────────────────────────────────────────────────────
 * Payroll Setup — one console for every payroll rule table.
 *
 * Replaces four separate pages (Allowance Types, Bonus Tiers, APIT Slabs,
 * EPF/Bank Directory) and adds the lookup tables that had no UI at all.
 *
 * Each resource is described declaratively below; a single CRUD engine renders
 * the table, the add/edit dialog and the delete action from that description,
 * so adding a resource is a config entry, not another page.
 *
 * The readiness strip at the top exists because an empty rule table does not
 * fail loudly — payroll silently computes zero tax, or defaults everyone to an
 * 8-hour day. Surfacing "0 rows" is the whole point of this screen.
 * ─────────────────────────────────────────────────────────────────────────── */

const num = (v) => (v == null || v === '' ? 0 : Number(v));

// What stops payroll running for one employee. Bank details are only required
// when they are paid by transfer — an employee paid in cash legitimately has
// no account, so flagging it would be noise.
const employeeGaps = (r) => {
  const gaps = [];
  if (!num(r.basic_salary)) gaps.push('salary');
  if (!r.epf_number) gaps.push('EPF no.');
  if (!r.bank_account_no) gaps.push('bank a/c');
  return gaps;
};

const money = (v) => num(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ─── Field renderers ────────────────────────────────────────────────────────
function Field({ def, value, onChange, disabled }) {
  const common = {
    size: 'small', fullWidth: true, disabled,
    label: def.label + (def.required ? ' *' : ''),
    value: value ?? '',
    onChange: (e) => onChange(def.key, e.target.value),
    helperText: def.help || ' ',
  };

  if (def.type === 'bool') {
    return (
      <FormControlLabel
        control={
          <Switch
            size="small"
            checked={Boolean(value)}
            disabled={disabled}
            onChange={(e) => onChange(def.key, e.target.checked)}
          />
        }
        label={<Typography variant="body2">{def.label}</Typography>}
      />
    );
  }

  if (def.type === 'select') {
    return (
      <TextField {...common} select>
        {(def.options || []).map((o) => (
          <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>
        ))}
      </TextField>
    );
  }

  if (def.type === 'number') {
    return (
      <TextField
        {...common}
        type="number"
        // Keep '' distinct from 0: a blank optional cap must not post as 0.
        onChange={(e) => onChange(def.key, e.target.value === '' ? '' : Number(e.target.value))}
        inputProps={{ step: def.step ?? 'any' }}
      />
    );
  }

  return <TextField {...common} />;
}

// ─── Resource definitions ───────────────────────────────────────────────────
// `why` explains the consequence of leaving the table empty — shown in the
// readiness strip and the empty state, so the gap is self-describing.
const RESOURCES = [
  {
    key: 'allowance-types',
    label: 'Allowance Types',
    endpoint: '/payroll/allowance-types/',
    idKey: 'id',
    title: (r) => r.name,
    why: 'Without these, no allowance can be picked when calculating a payslip.',
    empty: { name: '', calc_mode: 'FIXED', default_amount: 0, max_cap_amount: 0, is_active: true, notes: '' },
    fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      {
        key: 'calc_mode', label: 'Calculation', type: 'select', required: true,
        options: [
          { value: 'FIXED', label: 'Fixed amount' },
          { value: 'PERCENT', label: '% of basic salary' },
        ],
        help: 'Percent mode multiplies the basic salary.',
      },
      { key: 'default_amount', label: 'Default Amount / %', type: 'number', required: true },
      { key: 'max_cap_amount', label: 'Max Cap', type: 'number', help: '0 = no cap. Only applies to percent mode.' },
      { key: 'notes', label: 'Notes', type: 'text' },
      { key: 'is_active', label: 'Active', type: 'bool' },
    ],
    columns: [
      { key: 'name', label: 'Name', width: 190, sortKey: 'name', filterKey: 'f_name', filterType: 'text' },
      {
        key: 'calc_mode', label: 'Mode', width: 120,
        render: (r) => <Chip size="small" variant="outlined" label={r.calc_mode === 'PERCENT' ? '% of basic' : 'Fixed'} />,
      },
      {
        key: 'default_amount', label: 'Amount', width: 130, align: 'right',
        render: (r) => (r.calc_mode === 'PERCENT' ? `${num(r.default_amount)}%` : money(r.default_amount)),
      },
      {
        key: 'max_cap_amount', label: 'Cap', width: 110, align: 'right',
        render: (r) => (num(r.max_cap_amount) ? money(r.max_cap_amount) : '—'),
      },
    ],
  },
  {
    key: 'bonus-tiers',
    label: 'Bonus Tiers',
    endpoint: '/payroll/bonus-tiers/',
    idKey: 'id',
    title: (r) => r.label,
    why: 'Without tiers, the attendance bonus is never awarded.',
    empty: { label: 'Attendance Bonus', min_pct: 0, max_pct: 100, bonus_amount: 0, is_active: true },
    // Overlapping bands silently award the first match — warn before saving.
    validate: (form, rows) => {
      const lo = num(form.min_pct); const hi = num(form.max_pct);
      if (hi < lo) return 'Max % must be greater than or equal to Min %.';
      const clash = (rows || []).find((r) =>
        r.id !== form.id && r.is_active && num(r.min_pct) <= hi && num(r.max_pct) >= lo);
      if (clash) return `Overlaps existing tier "${clash.label}" (${num(clash.min_pct)}–${num(clash.max_pct)}%).`;
      return null;
    },
    fields: [
      { key: 'label', label: 'Label', type: 'text', required: true },
      { key: 'min_pct', label: 'Min Attendance %', type: 'number', required: true },
      { key: 'max_pct', label: 'Max Attendance %', type: 'number', required: true },
      { key: 'bonus_amount', label: 'Bonus Amount', type: 'number', required: true },
      { key: 'is_active', label: 'Active', type: 'bool' },
    ],
    columns: [
      { key: 'label', label: 'Label', width: 200, sortKey: 'label', filterKey: 'f_label', filterType: 'text' },
      {
        key: 'band', label: 'Attendance Band', width: 180, sortKey: 'min_pct',
        render: (r) => `${num(r.min_pct)}% – ${num(r.max_pct)}%`,
      },
      {
        key: 'bonus_amount', label: 'Bonus', width: 140, align: 'right', sortKey: 'bonus_amount',
        render: (r) => money(r.bonus_amount),
      },
    ],
  },
  {
    key: 'apit-slabs',
    label: 'APIT (PAYE) Slabs',
    endpoint: '/payroll/apit-slabs/',
    idKey: 'id',
    title: (r) => r.label || `${num(r.rate_pct)}%`,
    why: 'Without slabs, PAYE tax is computed as zero for every employee.',
    empty: { label: '', min_monthly: 0, max_monthly: '', rate_pct: 0, deduct_amount: 0, is_active: true },
    validate: (form) => {
      if (form.max_monthly !== '' && form.max_monthly != null
        && num(form.max_monthly) < num(form.min_monthly)) {
        return 'Max monthly must be greater than or equal to Min monthly.';
      }
      return null;
    },
    fields: [
      { key: 'label', label: 'Label', type: 'text', help: 'e.g. "Up to 100,000"' },
      { key: 'min_monthly', label: 'Min Monthly', type: 'number', required: true },
      { key: 'max_monthly', label: 'Max Monthly', type: 'number', help: 'Leave blank for the top (open-ended) slab.' },
      { key: 'rate_pct', label: 'Rate %', type: 'number', required: true },
      { key: 'deduct_amount', label: 'Deduct Amount', type: 'number', help: 'Subtracted after applying the rate.' },
      { key: 'is_active', label: 'Active', type: 'bool' },
    ],
    columns: [
      { key: 'label', label: 'Label', width: 170, sortKey: 'label', filterKey: 'f_label', filterType: 'text' },
      {
        key: 'range', label: 'Monthly Range', width: 210, sortKey: 'min_monthly',
        render: (r) => `${money(r.min_monthly)} – ${r.max_monthly == null || r.max_monthly === '' ? 'and above' : money(r.max_monthly)}`,
      },
      {
        key: 'rate_pct', label: 'Rate', width: 90, align: 'right', sortKey: 'rate_pct',
        render: (r) => `${num(r.rate_pct)}%`,
      },
      {
        key: 'deduct_amount', label: 'Deduct', width: 120, align: 'right',
        render: (r) => money(r.deduct_amount),
      },
    ],
  },
  {
    key: 'banks',
    label: 'Banks',
    endpoint: '/payroll/lookups/banks/',
    idKey: 'id',
    title: (r) => r.name,
    why: 'Without banks, the bank transfer export cannot resolve bank codes.',
    empty: { code: '', name: '', is_active: true },
    fields: [
      { key: 'code', label: 'Bank Code', type: 'text', required: true },
      { key: 'name', label: 'Bank Name', type: 'text', required: true },
      { key: 'is_active', label: 'Active', type: 'bool' },
    ],
    columns: [
      { key: 'code', label: 'Code', width: 110, sortKey: 'code', filterKey: 'f_code', filterType: 'text' },
      { key: 'name', label: 'Bank Name', width: 280, sortKey: 'name', filterKey: 'f_name', filterType: 'text' },
    ],
  },
  {
    key: 'bank-branches',
    label: 'Bank Branches',
    endpoint: '/payroll/lookups/bank-branches/',
    idKey: 'id',
    title: (r) => r.name,
    why: 'Branch codes are required on the bank transfer file.',
    dependsOn: 'banks',
    empty: { bank: '', code: '', name: '', is_active: true },
    fields: [
      {
        key: 'bank', label: 'Bank', type: 'select', required: true,
        optionsFrom: 'banks',
      },
      { key: 'code', label: 'Branch Code', type: 'text', required: true },
      { key: 'name', label: 'Branch Name', type: 'text', required: true },
      { key: 'is_active', label: 'Active', type: 'bool' },
    ],
    columns: [
      { key: 'bank_name', label: 'Bank', width: 190, sortKey: 'bank_name', filterKey: 'f_bank', filterType: 'text' },
      { key: 'code', label: 'Code', width: 110, sortKey: 'code', filterKey: 'f_code', filterType: 'text' },
      { key: 'name', label: 'Branch Name', width: 250, sortKey: 'name', filterKey: 'f_name', filterType: 'text' },
    ],
  },
  {
    // Employee payroll readiness. Read-only here on purpose: these fields are
    // owned by the employee record and the financial profile, so this tab
    // reports what is missing and links out rather than offering a second
    // place to edit the same data and quietly diverge.
    key: 'employees',
    label: 'Employees',
    endpoint: '/payroll/financial-profiles/',
    saveEndpoint: '/payroll/financial-profiles/bulk/',
    idKey: 'employee_id',
    title: (r) => r.fullname,
    why: 'Every employee needs a salary, EPF number and bank account before payroll can be run for them.',
    noCreate: true,
    noDelete: true,
    inlineEdit: true,
    // Only these reach the bulk endpoint; it ignores anything else. Salary and
    // EPF live on Employee, bank details on the financial profile, but the
    // endpoint splits them server-side so the grid treats them as one row.
    editableFields: ['basic_salary', 'epf_number', 'bank_name', 'bank_code', 'bank_branch_code', 'bank_account_no'],
    outletFilter: true,
    outletParam: 'outlet_id',
    // "Ready" means nothing required is missing — that is the number that
    // matters, not the headcount.
    countRows: (rows) => rows.filter((r) => !employeeGaps(r).length).length,
    fields: [],
    columns: [
      { key: 'empcode', label: 'Code', width: 90, sortKey: 'empcode', filterKey: 'f_empcode', filterType: 'text' },
      { key: 'fullname', label: 'Employee', width: 200, sortKey: 'fullname', filterKey: 'f_fullname', filterType: 'text' },
      {
        key: 'role', label: 'Role', width: 130, sortKey: 'role', filterKey: 'f_role', filterType: 'text',
        render: (r) => (r.role
          ? <Chip size="small" variant="outlined" label={r.role} />
          : <Typography variant="caption" color="text.disabled">—</Typography>),
      },
      { key: 'primary_outlet_name', label: 'Outlet', width: 140, sortKey: 'primary_outlet_name', filterKey: 'f_outlet', filterType: 'text' },
      { key: 'basic_salary', label: 'Basic', width: 130, align: 'right', sortKey: 'basic_salary', edit: 'number' },
      { key: 'epf_number', label: 'EPF No.', width: 130, sortKey: 'epf_number', filterKey: 'f_epf', filterType: 'text', edit: 'text' },
      { key: 'bank_code', label: 'Bank', width: 110, sortKey: 'bank_code', edit: 'text' },
      { key: 'bank_branch_code', label: 'Branch', width: 100, sortKey: 'bank_branch_code', edit: 'text' },
      { key: 'bank_account_no', label: 'Bank A/C', width: 160, sortKey: 'bank_account_no', edit: 'text' },
    ],
  },
  {
    // Unlike the other resources this is per-employee, not a small rule list:
    // the endpoint returns every active employee, with `configured` false when
    // no schedule row exists (the engine then silently assumes 8h Mon–Fri /
    // 6h Sat). So "empty" here means none configured, not zero rows — readiness
    // counts configured employees via countRows below.
    key: 'work-schedules',
    label: 'Work Schedules',
    endpoint: '/payroll/work-schedules/',
    idKey: 'employee_id',
    title: (r) => r.fullname,
    why: 'Employees without a schedule default to 8h Mon–Fri / 6h Sat, which changes OT and gross pay.',
    noCreate: true,       // schedules are upserted per employee, never created ad hoc
    noDelete: true,
    upsertById: true,     // PUT /work-schedules/<employee_id>/
    outletFilter: true,
    countRows: (rows) => rows.filter((r) => r.configured).length,
    empty: {
      mon_hours: 8, tue_hours: 8, wed_hours: 8, thu_hours: 8,
      fri_hours: 8, sat_hours: 6, sun_hours: 0,
      ot_multiplier: 1.5, holiday_multiplier: 2,
    },
    fields: [
      { key: 'mon_hours', label: 'Mon', type: 'number', required: true, step: 0.5 },
      { key: 'tue_hours', label: 'Tue', type: 'number', required: true, step: 0.5 },
      { key: 'wed_hours', label: 'Wed', type: 'number', required: true, step: 0.5 },
      { key: 'thu_hours', label: 'Thu', type: 'number', required: true, step: 0.5 },
      { key: 'fri_hours', label: 'Fri', type: 'number', required: true, step: 0.5 },
      { key: 'sat_hours', label: 'Sat', type: 'number', required: true, step: 0.5 },
      { key: 'sun_hours', label: 'Sun', type: 'number', required: true, step: 0.5 },
      { key: 'ot_multiplier', label: 'OT Multiplier', type: 'number', required: true, step: 0.1 },
      { key: 'holiday_multiplier', label: 'Holiday Multiplier', type: 'number', required: true, step: 0.1 },
    ],
    validate: (form) => {
      const total = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
        .reduce((a, d) => a + num(form[`${d}_hours`]), 0);
      if (total <= 0) return 'A schedule must have at least some working hours.';
      if (total > 84) return `Weekly total is ${total}h — that exceeds 84h (12h every day). Check the values.`;
      for (const d of ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']) {
        if (num(form[`${d}_hours`]) > 24) return 'A single day cannot exceed 24 hours.';
        if (num(form[`${d}_hours`]) < 0) return 'Hours cannot be negative.';
      }
      if (num(form.ot_multiplier) <= 0 || num(form.holiday_multiplier) <= 0) {
        return 'Multipliers must be greater than zero.';
      }
      return null;
    },
    columns: [
      { key: 'empcode', label: 'Code', width: 90, sortKey: 'empcode', filterKey: 'f_empcode', filterType: 'text' },
      { key: 'fullname', label: 'Employee', width: 190, sortKey: 'fullname', filterKey: 'f_fullname', filterType: 'text' },
      { key: 'primary_outlet_name', label: 'Outlet', width: 140, sortKey: 'primary_outlet_name', filterKey: 'f_outlet', filterType: 'text' },
      ...[['mon_hours', 'Mon'], ['tue_hours', 'Tue'], ['wed_hours', 'Wed'], ['thu_hours', 'Thu'],
        ['fri_hours', 'Fri'], ['sat_hours', 'Sat'], ['sun_hours', 'Sun']].map(([k, label]) => ({
        key: k, label, width: 62, align: 'center', sortKey: k,
        render: (r) => (num(r[k]) === 0
          ? <Typography variant="caption" color="text.disabled">off</Typography>
          : <Typography variant="body2">{num(r[k])}</Typography>),
      })),
      {
        key: '_weekly', label: 'Week', width: 80, align: 'right',
        render: (r) => (
          <Typography variant="body2" fontWeight={600}>
            {['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
              .reduce((a, d) => a + num(r[`${d}_hours`]), 0)}h
          </Typography>
        ),
      },
      {
        key: 'ot_multiplier', label: 'OT ×', width: 70, align: 'center',
        render: (r) => `${num(r.ot_multiplier)}×`,
      },
    ],
  },
  {
    key: 'epf-zones',
    label: 'EPF Zones',
    endpoint: '/payroll/lookups/epf-zones/',
    idKey: 'id',
    title: (r) => r.name || r.code,
    why: 'The EPF submission file is grouped by zone code.',
    empty: { code: '', name: '', is_active: true },
    fields: [
      { key: 'code', label: 'Zone Code', type: 'text', required: true },
      { key: 'name', label: 'Zone Name', type: 'text' },
      { key: 'is_active', label: 'Active', type: 'bool' },
    ],
    columns: [
      { key: 'code', label: 'Code', width: 110, sortKey: 'code', filterKey: 'f_code', filterType: 'text' },
      { key: 'name', label: 'Zone Name', width: 280, sortKey: 'name', filterKey: 'f_name', filterType: 'text' },
    ],
  },
];

// ─── Main ───────────────────────────────────────────────────────────────────
export default function PayrollSetup() {
  const [tab, setTab] = useState(0);
  const [data, setData] = useState({});       // key -> rows[]
  const [counts, setCounts] = useState({});   // key -> active count
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState(null); // { resourceKey, form, isNew }
  const [dialogError, setDialogError] = useState('');
  const [saving, setSaving] = useState(false);

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [columnFilters, setColumnFilters] = useState({});
  const [sortBy, setSortBy] = useState({ key: '', dir: 'asc' });

  // Outlet scoping, used only by per-employee resources (work schedules).
  const [outlets, setOutlets] = useState([]);
  const [outletId, setOutletId] = useState('all');

  // Inline grid editing: edits[employeeId][field] = value. Kept separate from
  // the loaded rows so unsaved work is obvious and can be discarded wholesale,
  // and so a refresh never silently drops changes without warning.
  const [edits, setEdits] = useState({});
  const [savingGrid, setSavingGrid] = useState(false);
  const [saveResult, setSaveResult] = useState(null);
  const [savingRow, setSavingRow] = useState(null);
  const [toast, setToast] = useState(null);

  const dirtyCount = Object.keys(edits).length;

  const setCell = useCallback((rowId, field, value, original) => {
    setEdits((prev) => {
      const row = { ...(prev[rowId] || {}) };
      // Returning a cell to its loaded value clears it, so the dirty count
      // reflects real changes rather than every cell that was touched.
      const same = (original ?? '') === '' ? (value ?? '') === '' : String(original) === String(value);
      if (same) delete row[field];
      else row[field] = value;
      const next = { ...prev };
      if (Object.keys(row).length) next[rowId] = row;
      else delete next[rowId];
      return next;
    });
  }, []);

  const resource = RESOURCES[tab];

  // Load every resource once so the readiness strip is accurate for all tabs,
  // not just the visible one. Failures are per-resource, so one dead endpoint
  // does not blank the whole console.
  const fetchAll = useCallback(async () => {
    setLoading(true); setError('');
    const next = {}; const nextCounts = {}; const failed = [];
    await Promise.all(RESOURCES.map(async (r) => {
      try {
        const res = await api.get(r.endpoint, {
          params: r.outletFilter && outletId !== 'all'
            ? { [r.outletParam || 'outlet']: outletId }
            : undefined,
        });
        const rows = Array.isArray(res.data) ? res.data : (res.data?.results || []);
        next[r.key] = rows;
        nextCounts[r.key] = r.countRows
          ? r.countRows(rows)
          : rows.filter((x) => x.is_active !== false).length;
      } catch {
        next[r.key] = [];
        nextCounts[r.key] = null; // null = could not load, distinct from 0
        failed.push(r.label);
      }
    }));
    setData(next); setCounts(nextCounts);
    if (failed.length) setError(`Could not load: ${failed.join(', ')}.`);
    setLoading(false);
  }, [outletId]);

  useEffect(() => { fetchAll(); }, [fetchAll]);

  useEffect(() => {
    api.get('/api/outlets/')
      .then((res) => setOutlets(Array.isArray(res.data) ? res.data : (res.data?.results || [])))
      .catch(() => {});
  }, []);

  useEffect(() => { setPage(1); setColumnFilters({}); setSortBy({ key: '', dir: 'asc' }); setSaveResult(null); }, [tab]);

  // Unsaved inline edits are easy to lose by navigating away; warn on reload
  // and on in-app tab/outlet switches rather than discarding them silently.
  useEffect(() => {
    if (!dirtyCount) return undefined;
    const onBeforeUnload = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirtyCount]);

  const guardedSetTab = (v) => {
    if (dirtyCount && !window.confirm(
      `You have unsaved changes to ${dirtyCount} employee${dirtyCount > 1 ? 's' : ''}. Discard them?`
    )) return;
    setEdits({});
    setTab(v);
  };

  const guardedSetOutlet = (v) => {
    if (dirtyCount && !window.confirm(
      `You have unsaved changes to ${dirtyCount} employee${dirtyCount > 1 ? 's' : ''}. Discard them?`
    )) return;
    setEdits({});
    setOutletId(v);
  };

  const rows = useMemo(() => data[resource.key] || [], [data, resource.key]);

  // Resolve select options that reference another resource (e.g. branch → bank)
  const fieldsWithOptions = useMemo(() => resource.fields.map((f) => {
    if (!f.optionsFrom) return f;
    const src = data[f.optionsFrom] || [];
    return {
      ...f,
      options: src.map((o) => ({ value: o.id, label: o.name || o.code })),
      help: src.length ? f.help : `Add a ${f.label.toLowerCase()} first.`,
    };
  }), [resource, data]);

  const openNew = () => {
    setDialogError('');
    setDialog({ resourceKey: resource.key, isNew: true, form: { ...resource.empty } });
  };

  const openEdit = (row) => {
    setDialogError('');
    const form = { id: row[resource.idKey] };
    for (const f of resource.fields) {
      // FK fields serialize as an id or a nested object depending on endpoint.
      const raw = row[f.key];
      form[f.key] = raw && typeof raw === 'object' ? raw.id : raw ?? resource.empty[f.key];
    }
    setDialog({
      resourceKey: resource.key,
      isNew: false,
      form,
      subtitle: resource.upsertById
        ? `${row.fullname}${row.empcode ? ` · ${row.empcode}` : ''}${row.configured ? '' : ' · currently on default hours'}`
        : undefined,
    });
  };

  const updateField = (key, value) =>
    setDialog((d) => ({ ...d, form: { ...d.form, [key]: value } }));

  const save = async () => {
    const def = RESOURCES.find((r) => r.key === dialog.resourceKey);
    const form = dialog.form;

    const missing = def.fields
      .filter((f) => f.required && (form[f.key] === '' || form[f.key] == null))
      .map((f) => f.label);
    if (missing.length) { setDialogError(`Required: ${missing.join(', ')}.`); return; }

    if (def.validate) {
      const msg = def.validate(form, data[def.key]);
      if (msg) { setDialogError(msg); return; }
    }

    setSaving(true); setDialogError('');
    try {
      const { id, ...payload } = form;
      // Blank optional numbers must post as null, not '' (DRF rejects '').
      for (const f of def.fields) {
        if (f.type === 'number' && payload[f.key] === '') payload[f.key] = null;
      }
      if (def.upsertById) {
        // Per-employee upsert: the row always exists conceptually, so PUT to
        // the employee id whether or not a schedule has been saved before.
        await api.put(`${def.endpoint}${id}/`, payload);
      } else if (id) {
        await api.patch(`${def.endpoint}${id}/`, payload);
      } else {
        await api.post(def.endpoint, payload);
      }
      setDialog(null);
      await fetchAll();
    } catch (err) {
      const body = err.response?.data;
      setDialogError(
        body?.error
        || (body && typeof body === 'object' ? Object.entries(body).map(([k, v]) => `${k}: ${[].concat(v).join(' ')}`).join(' · ') : '')
        || 'Save failed.'
      );
    } finally { setSaving(false); }
  };

  // Save one employee's pending edits. Shares the bulk endpoint — it takes a
  // rows[] of any length — so row and grid saves cannot diverge in behaviour.
  const saveRow = async (rowId) => {
    const def = resource;
    const fields = edits[rowId];
    if (!fields) return;

    const row = { employee_id: Number(rowId) };
    for (const [k, v] of Object.entries(fields)) {
      if (!def.editableFields || def.editableFields.includes(k)) {
        const col = def.columns.find((c) => c.key === k);
        row[k] = col?.edit === 'number' ? (v === '' ? null : Number(v)) : v;
      }
    }

    setSavingRow(rowId); setError('');
    try {
      const res = await api.post(def.saveEndpoint, { rows: [row] });
      const { updated = 0, errors: rowErrors = [] } = res.data || {};
      if (rowErrors.length) {
        // Keep the edits so the value is not lost and can be corrected.
        setToast({ severity: 'error', msg: `Save failed: ${rowErrors[0].error}` });
      } else {
        const name = rows.find((r) => String(r[def.idKey]) === String(rowId))?.fullname || 'Employee';
        setEdits((prev) => {
          const next = { ...prev };
          delete next[rowId];
          return next;
        });
        setToast({ severity: 'success', msg: `${name} saved.`, count: updated });
        await fetchAll();
      }
    } catch (err) {
      setToast({ severity: 'error', msg: err.response?.data?.error || 'Save failed.' });
    } finally { setSavingRow(null); }
  };

  const saveGrid = async () => {
    const def = resource;
    const payloadRows = Object.entries(edits).map(([id, fields]) => {
      const row = { employee_id: Number(id) };
      for (const [k, v] of Object.entries(fields)) {
        if (!def.editableFields || def.editableFields.includes(k)) {
          // Numeric fields must post as a number or null; '' would be rejected.
          const col = def.columns.find((c) => c.key === k);
          row[k] = col?.edit === 'number' ? (v === '' ? null : Number(v)) : v;
        }
      }
      return row;
    });
    if (!payloadRows.length) return;

    setSavingGrid(true); setError(''); setSaveResult(null);
    try {
      const res = await api.post(def.saveEndpoint, { rows: payloadRows });
      const { updated = 0, errors: rowErrors = [] } = res.data || {};
      // Only clear the cells that actually saved, so failed rows keep their
      // pending values for another attempt instead of being silently lost.
      if (rowErrors.length) {
        const failed = new Set(rowErrors.map((e) => String(e.employee_id)));
        setEdits((prev) => Object.fromEntries(
          Object.entries(prev).filter(([id]) => failed.has(id))
        ));
      } else {
        setEdits({});
      }
      setSaveResult({ updated, errors: rowErrors });
      setToast(rowErrors.length
        ? { severity: 'warning', msg: `Saved ${updated}, ${rowErrors.length} failed.` }
        : { severity: 'success', msg: `Saved ${updated} employee${updated === 1 ? '' : 's'}.` });
      await fetchAll();
    } catch (err) {
      setError(err.response?.data?.error || 'Save failed — no changes were applied.');
    } finally { setSavingGrid(false); }
  };

  const remove = async (row) => {
    const name = resource.title(row) || 'this entry';
    if (!window.confirm(`Deactivate "${name}"?`)) return;
    setError('');
    try {
      await api.delete(`${resource.endpoint}${row[resource.idKey]}/`);
      await fetchAll();
    } catch {
      setError(`Failed to deactivate "${name}".`);
    }
  };

  // Inline-editable grid: turn `edit`-flagged columns into inputs bound to the
  // edits map, and append a per-row status column.
  const inlineColumns = useMemo(() => {
    if (!resource.inlineEdit) return null;
    return [
      ...resource.columns.map((col) => {
        if (!col.edit) return col;
        return {
          ...col,
          render: (row) => {
            const id = row[resource.idKey];
            const pending = edits[id]?.[col.key];
            const value = pending !== undefined ? pending : (row[col.key] ?? '');
            const isDirty = pending !== undefined;
            const isEmpty = value === '' || value == null
              || (col.edit === 'number' && Number(value) === 0);
            return (
              <TextField
                variant="standard"
                size="small"
                type={col.edit === 'number' ? 'number' : 'text'}
                value={value}
                placeholder={isEmpty ? 'missing' : ''}
                onChange={(e) => setCell(id, col.key, e.target.value, row[col.key])}
                disabled={savingGrid}
                inputProps={{
                  style: {
                    textAlign: col.align === 'right' ? 'right' : 'left',
                    fontSize: '0.8rem',
                  },
                }}
                sx={{
                  width: '100%',
                  '& .MuiInput-input::placeholder': { color: 'error.main', opacity: 0.8, fontWeight: 600 },
                  '& .MuiInput-root': {
                    bgcolor: isDirty ? 'warning.light' : 'transparent',
                    px: isDirty ? 0.5 : 0,
                    borderRadius: 0.5,
                  },
                }}
              />
            );
          },
        };
      }),
      {
        // Per-row save, so a single correction does not require finding the
        // toolbar. Only enabled when that row actually has pending edits.
        key: '_row_save', label: '', width: 80, align: 'center',
        render: (row) => {
          const id = row[resource.idKey];
          const hasEdits = Boolean(edits[id]);
          const busy = String(savingRow) === String(id);
          return (
            <Tooltip title={hasEdits ? 'Save this employee' : 'No changes'}>
              <span>
                <Button
                  size="small"
                  variant={hasEdits ? 'contained' : 'text'}
                  disabled={!hasEdits || busy || savingGrid}
                  onClick={() => saveRow(id)}
                  sx={{ minWidth: 62, px: 1 }}
                  startIcon={busy
                    ? <CircularProgress size={13} color="inherit" />
                    : <SaveIcon sx={{ fontSize: 15 }} />}
                >
                  {busy ? '' : 'Save'}
                </Button>
              </span>
            </Tooltip>
          );
        },
      },
      {
        key: '_gaps_status', label: 'Payroll Ready', width: 200,
        render: (row) => {
          const id = row[resource.idKey];
          // Evaluate readiness against pending edits so the chip responds as
          // gaps are filled, before anything is saved.
          const merged = { ...row, ...(edits[id] || {}) };
          const gaps = employeeGaps(merged);
          return gaps.length === 0
            ? <Chip size="small" color="success" label="Ready" sx={{ fontWeight: 600 }} />
            : <Chip size="small" color="error" variant="outlined"
              label={`missing: ${gaps.join(', ')}`} sx={{ fontWeight: 600, maxWidth: 190 }} />;
        },
      },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resource, edits, savingGrid, savingRow, setCell]);

  const columns = useMemo(() => (resource.inlineEdit ? inlineColumns : resource.readOnly ? resource.columns : [
    ...resource.columns,
    // Per-employee resources report "Configured" vs "Default" instead of
    // active/inactive — an unconfigured row is a silent default, not a disabled
    // record, and that distinction is the point of the column.
    resource.upsertById
      ? {
        key: 'configured', label: 'Status', width: 120, align: 'center', sortKey: 'configured',
        filterKey: 'f_configured', filterType: 'bool',
        boolLabels: { true: 'Configured', false: 'Default' },
        render: (r) => (
          <Chip
            size="small"
            label={r.configured ? 'Configured' : 'Default'}
            color={r.configured ? 'success' : 'warning'}
            variant={r.configured ? 'filled' : 'outlined'}
            sx={{ fontWeight: 600 }}
          />
        ),
      }
      : {
        key: 'is_active', label: 'Status', width: 110, align: 'center', sortKey: 'is_active',
        render: (r) => (
          <Chip
            size="small"
            label={r.is_active === false ? 'Inactive' : 'Active'}
            color={r.is_active === false ? 'default' : 'success'}
            variant={r.is_active === false ? 'outlined' : 'filled'}
            sx={{ fontWeight: 600 }}
          />
        ),
      },
    {
      key: '_actions', label: '', width: resource.noDelete ? 60 : 90, align: 'center',
      render: (r) => (
        <Box sx={{ display: 'flex', gap: 0.25, justifyContent: 'center' }}>
          <Tooltip title="Edit">
            <IconButton size="small" color="primary" onClick={() => openEdit(r)}>
              <EditIcon fontSize="small" />
            </IconButton>
          </Tooltip>
          {!resource.noDelete && (
            <Tooltip title="Deactivate">
              <IconButton size="small" color="error" onClick={() => remove(r)}>
                <DeleteIcon fontSize="small" />
              </IconButton>
            </Tooltip>
          )}
        </Box>
      ),
    },
  ]), [resource, data]); // eslint-disable-line react-hooks/exhaustive-deps

  const filteredRows = useMemo(
    () => applyClientFilters(rows, columns, columnFilters, sortBy),
    [rows, columns, columnFilters, sortBy]
  );
  const pagedRows = useMemo(
    () => filteredRows.slice((page - 1) * pageSize, page * pageSize),
    [filteredRows, page, pageSize]
  );

  const gaps = RESOURCES.filter((r) => counts[r.key] === 0);

  return (
    <Box sx={{ width: '95%', mx: 'auto', mt: 4, display: 'flex', flexDirection: 'column', gap: 2 }}>
      <PageHeader
        title="Payroll Setup"
        subtitle="Every payroll rule and lookup table in one place. Payroll cannot be run correctly until each of these is filled in."
        actions={
          <Tooltip title="Refresh all">
            <span>
              <IconButton onClick={fetchAll} disabled={loading} color="primary">
                {loading ? <CircularProgress size={18} /> : <RefreshIcon />}
              </IconButton>
            </span>
          </Tooltip>
        }
      />

      {error && <Alert severity="error" onClose={() => setError('')}>{error}</Alert>}

      {/* Readiness strip — an empty rule table fails silently at calculation
          time, so it is called out here before anyone runs payroll. */}
      <Paper variant="outlined" sx={{ p: 2, borderRadius: 2 }}>
        <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 1.5 }}>
          {gaps.length
            ? <WarningAmberIcon fontSize="small" color="warning" />
            : <CheckCircleOutlineIcon fontSize="small" color="success" />}
          <Typography variant="subtitle2" fontWeight={700}>
            {gaps.length
              ? `${gaps.length} of ${RESOURCES.length} tables are empty — payroll is not ready`
              : 'All rule tables have data'}
          </Typography>
        </Stack>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
          {RESOURCES.map((r, i) => {
            const c = counts[r.key];
            return (
              <Chip
                key={r.key}
                size="small"
                onClick={() => guardedSetTab(i)}
                label={`${r.label}: ${c == null ? '—' : c}`}
                color={c == null ? 'default' : c === 0 ? 'warning' : 'success'}
                variant={c ? 'outlined' : 'filled'}
                sx={{ fontWeight: 600, cursor: 'pointer' }}
              />
            );
          })}
        </Box>
        {gaps.length > 0 && (
          <>
            <Divider sx={{ my: 1.5 }} />
            <Stack spacing={0.5}>
              {gaps.map((g) => (
                <Typography key={g.key} variant="caption" color="text.secondary">
                  <strong>{g.label}</strong> — {g.why}
                </Typography>
              ))}
            </Stack>
          </>
        )}
      </Paper>

      <Paper variant="outlined" sx={{ borderRadius: 2, overflow: 'hidden' }}>
        <Tabs
          value={tab}
          onChange={(_, v) => guardedSetTab(v)}
          variant="scrollable"
          scrollButtons="auto"
          sx={{ borderBottom: 1, borderColor: 'divider', px: 1 }}
        >
          {RESOURCES.map((r) => (
            <Tab
              key={r.key}
              label={
                <Badge
                  color="warning"
                  variant="dot"
                  invisible={counts[r.key] !== 0}
                  sx={{ '& .MuiBadge-dot': { right: -8, top: 2 } }}
                >
                  <Typography variant="body2" sx={{ textTransform: 'none', fontWeight: 600 }}>
                    {r.label}
                  </Typography>
                </Badge>
              }
            />
          ))}
        </Tabs>

        <Box sx={{ p: 2, display: 'flex', flexDirection: 'column', gap: 1.5 }}>
          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
            <Typography variant="caption" color="text.secondary">{resource.why}</Typography>
            <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'center' }}>
              {resource.outletFilter && (
                <TextField
                  select size="small" label="Outlet" value={outletId}
                  onChange={(e) => guardedSetOutlet(e.target.value)}
                  sx={{ minWidth: 180 }}
                >
                  <MenuItem value="all">All Outlets</MenuItem>
                  {outlets.map((o) => <MenuItem key={o.id} value={o.id}>{o.name}</MenuItem>)}
                </TextField>
              )}
              {resource.inlineEdit && (
                <>
                  <Button
                    size="small" variant="text" color="inherit"
                    disabled={!dirtyCount || savingGrid}
                    onClick={() => { setEdits({}); setSaveResult(null); }}
                  >
                    Discard
                  </Button>
                  <Button
                    size="small" variant="contained"
                    disabled={!dirtyCount || savingGrid}
                    onClick={saveGrid}
                    startIcon={savingGrid ? <CircularProgress size={15} color="inherit" /> : <SaveIcon />}
                  >
                    {savingGrid
                      ? 'Saving…'
                      : `Save${dirtyCount ? ` ${dirtyCount} row${dirtyCount > 1 ? 's' : ''}` : ''}`}
                  </Button>
                </>
              )}
              {!resource.noCreate && (
                <Button
                  variant="contained"
                  size="small"
                  startIcon={<AddIcon />}
                  onClick={openNew}
                  disabled={Boolean(resource.dependsOn) && !(data[resource.dependsOn] || []).length}
                >
                  Add {resource.label.replace(/s$/, '')}
                </Button>
              )}
            </Box>
          </Box>

          {/* Employee readiness breakdown — which gap blocks how many people,
              so the biggest fix is obvious before opening the table. */}
          {saveResult && resource.inlineEdit && (
            <Alert
              severity={saveResult.errors?.length ? 'warning' : 'success'}
              onClose={() => setSaveResult(null)}
            >
              Saved {saveResult.updated} employee{saveResult.updated === 1 ? '' : 's'}.
              {saveResult.errors?.length > 0 && (
                <> {saveResult.errors.length} row{saveResult.errors.length > 1 ? 's' : ''} failed and{' '}
                  {saveResult.errors.length > 1 ? 'remain' : 'remains'} unsaved:{' '}
                  {saveResult.errors.slice(0, 5).map((e) => `#${e.employee_id} (${e.error})`).join(', ')}
                  {saveResult.errors.length > 5 && ` +${saveResult.errors.length - 5} more`}
                </>
              )}
            </Alert>
          )}

          {(resource.readOnly || resource.inlineEdit) && rows.length > 0 && (() => {
            // Count against pending edits so the banner tracks the grid live.
            const merged = rows.map((r) => ({ ...r, ...(edits[r[resource.idKey]] || {}) }));
            const ready = merged.filter((r) => !employeeGaps(r).length).length;
            const noSalary = merged.filter((r) => !num(r.basic_salary)).length;
            const noEpf = merged.filter((r) => !r.epf_number).length;
            const noBank = merged.filter((r) => !r.bank_account_no).length;
            return (
              <Alert severity={ready === rows.length ? 'success' : 'warning'} sx={{ alignItems: 'center' }}>
                <strong>{ready}</strong> of <strong>{rows.length}</strong> employees are payroll-ready
                {ready !== rows.length && (
                  <> — missing salary: <strong>{noSalary}</strong> · missing EPF no.: <strong>{noEpf}</strong> · missing bank a/c: <strong>{noBank}</strong></>
                )}
              </Alert>
            );
          })()}

          {resource.dependsOn && !(data[resource.dependsOn] || []).length && (
            <Alert severity="info">
              Add at least one {resource.dependsOn.replace('-', ' ')} entry first.
            </Alert>
          )}

          <DataTable
            columns={columns}
            rows={pagedRows}
            getRowId={(r) => r[resource.idKey]}
            loading={loading}
            page={page}
            pageSize={pageSize}
            totalCount={filteredRows.length}
            onPageChange={setPage}
            onPageSizeChange={(n) => { setPageSize(n); setPage(1); }}
            filters={columnFilters}
            onFilterChange={(k, v) => {
              const next = { ...columnFilters, [k]: v };
              if (v === '' || v == null) delete next[k];
              setColumnFilters(next); setPage(1);
            }}
            sortBy={sortBy}
            onSortChange={(s) => { setSortBy(s); setPage(1); }}
            emptyMessage={`No ${resource.label.toLowerCase()} yet — ${resource.why}`}
          />
        </Box>
      </Paper>

      {/* Save confirmation. Auto-hides on success; errors stay until dismissed
          so a failed save is not missed. */}
      <Snackbar
        open={Boolean(toast)}
        autoHideDuration={toast?.severity === 'error' ? null : 3000}
        onClose={(_, reason) => { if (reason !== 'clickaway') setToast(null); }}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        {toast ? (
          <Alert
            severity={toast.severity}
            variant="filled"
            onClose={() => setToast(null)}
            sx={{ boxShadow: 3 }}
          >
            {toast.msg}
          </Alert>
        ) : undefined}
      </Snackbar>

      {/* ─── Add / Edit dialog ─────────────────────────────────────────── */}
      <Dialog open={Boolean(dialog)} onClose={() => !saving && setDialog(null)} maxWidth="sm" fullWidth>
        {dialog && (() => {
          const def = RESOURCES.find((r) => r.key === dialog.resourceKey);
          const fields = def.key === resource.key ? fieldsWithOptions : def.fields;
          return (
            <>
              <DialogTitle sx={{ pb: 1 }}>
                {dialog.isNew
                  ? `New ${def.label.replace(/s$/, '')}`
                  : `Edit ${def.label.replace(/s$/, '')}`}
                {dialog.subtitle && (
                  <Typography variant="body2" color="text.secondary" sx={{ mt: 0.3 }}>
                    {dialog.subtitle}
                  </Typography>
                )}
              </DialogTitle>
              <DialogContent dividers>
                {dialogError && <Alert severity="error" sx={{ mb: 2 }}>{dialogError}</Alert>}
                {def.upsertById && (
                  <Alert
                    severity={
                      ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
                        .reduce((a, d) => a + num(dialog.form[`${d}_hours`]), 0) > 60
                        ? 'warning' : 'info'
                    }
                    sx={{ mb: 2 }}
                  >
                    Weekly total:{' '}
                    <strong>
                      {['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
                        .reduce((a, d) => a + num(dialog.form[`${d}_hours`]), 0)}h
                    </strong>
                    {' — hours above this are treated as overtime.'}
                  </Alert>
                )}
                <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1.5, pt: 0.5 }}>
                  {fields.map((f) => (
                    <Box key={f.key} sx={{ gridColumn: f.type === 'bool' || f.full ? '1 / -1' : 'auto' }}>
                      <Field def={f} value={dialog.form[f.key]} onChange={updateField} disabled={saving} />
                    </Box>
                  ))}
                </Box>
              </DialogContent>
              <DialogActions sx={{ px: 3, py: 2 }}>
                <Button onClick={() => setDialog(null)} disabled={saving}>Cancel</Button>
                <Button variant="contained" onClick={save} disabled={saving}
                  startIcon={saving ? <CircularProgress size={16} color="inherit" /> : null}>
                  {saving ? 'Saving…' : 'Save'}
                </Button>
              </DialogActions>
            </>
          );
        })()}
      </Dialog>
    </Box>
  );
}
