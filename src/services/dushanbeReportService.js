/**
 * "Received in Dushanbe" report — reconciles what was dispatched (AWB / weekly
 * report) against what the Dushanbe warehouse actually received.
 *
 * A parcel counts as received in Dushanbe from the FIRST status-history entry
 * with a destination status (arrived / customs / ready for pickup / delivered),
 * so a parcel the operator moved straight to "ready for pickup" still counts.
 */
const path = require('path');
const fs = require('fs');
const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');
const { supabaseAdmin } = require('../config/supabase');

const RECEIVED_STATUSES = ['arrived_in_dushanbe', 'customs_clearance', 'ready_for_pickup', 'delivered'];

const STATUS_RU = {
  awaiting_arrival: 'Ожидает прибытия',
  received_at_warehouse: 'Принято на склад',
  processing: 'Обработка',
  assigned_to_flight: 'Назначен на рейс',
  dispatched: 'Отправлен',
  in_transit: 'В пути',
  arrived_in_dushanbe: 'Прибыл в Душанбе',
  customs_clearance: 'Таможня',
  ready_for_pickup: 'Готово к выдаче',
  delivered: 'Выдано',
  unknown_recipient: 'Неизвестный получатель',
  cancelled: 'Отменено',
};

const PARCEL_SELECT = `id, tracking_number, weight, status, customer_id, airway_bill_id, recipient_name, recipient_is_customer,
  customers(id, customer_code, first_name, last_name, middle_name, phone, delivery_address),
  warehouses(id, name, country),
  airway_bills(id, awb_number)`;

const CHUNK = 200;
const PAGE = 1000;

const chunk = (arr, size) => {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

/** Fetch every row of a query, paging past PostgREST's 1000-row cap. */
const fetchAll = async (buildQuery) => {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await buildQuery().range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return rows;
};

/** First destination-status entry per parcel: Map(parcel_id -> { at, by }). */
const firstReceipts = async (parcelIds) => {
  const map = new Map();
  for (const ids of chunk(parcelIds, CHUNK)) {
    const rows = await fetchAll(() => supabaseAdmin
      .from('parcel_status_history')
      .select('parcel_id, status, changed_by, created_at')
      .in('parcel_id', ids)
      .in('status', RECEIVED_STATUSES)
      .order('created_at', { ascending: true }));
    for (const r of rows) {
      if (!map.has(r.parcel_id)) map.set(r.parcel_id, { at: r.created_at, by: r.changed_by });
    }
  }
  return map;
};

const fetchParcels = async (ids) => {
  const out = [];
  for (const part of chunk(ids, CHUNK)) {
    const { data, error } = await supabaseAdmin.from('parcels').select(PARCEL_SELECT).in('id', part);
    if (error) throw error;
    out.push(...(data || []));
  }
  return out;
};

const fetchStaffNames = async (ids) => {
  const names = new Map();
  const unique = [...new Set(ids.filter(Boolean))];
  for (const part of chunk(unique, CHUNK)) {
    const { data } = await supabaseAdmin.from('customers').select('id, first_name, last_name').in('id', part);
    for (const c of data || []) names.set(c.id, `${c.last_name || ''} ${c.first_name || ''}`.trim());
  }
  return names;
};

const fullName = (c) => (c ? [c.last_name, c.first_name, c.middle_name].filter(Boolean).join(' ') : '');

const toRow = (parcel, receipt, staffNames) => {
  const c = parcel.customers;
  const received = !!receipt || RECEIVED_STATUSES.includes(parcel.status);
  return {
    tracking_number: parcel.tracking_number,
    customer_code: c?.customer_code || '',
    customer_name: c ? fullName(c) : (parcel.recipient_name || 'Неизвестный получатель'),
    phone: c?.phone || '',
    delivery_address: c?.delivery_address || '',
    weight: parcel.weight != null ? parseFloat(parcel.weight) : null,
    awb_number: parcel.airway_bills?.awb_number || '',
    warehouse: parcel.warehouses ? `${parcel.warehouses.name} (${parcel.warehouses.country})` : '',
    status: STATUS_RU[parcel.status] || parcel.status || '',
    received,
    received_at: receipt?.at || null,
    received_by: receipt?.by ? (staffNames.get(receipt.by) || '') : '',
  };
};

const summarize = (rows) => {
  const received = rows.filter((r) => r.received);
  const missing = rows.filter((r) => !r.received);
  const weight = (list) => list.reduce((s, r) => s + (r.weight || 0), 0);
  return {
    total: rows.length,
    received: received.length,
    missing: missing.length,
    totalWeight: weight(rows),
    receivedWeight: weight(received),
    missingWeight: weight(missing),
  };
};

const sortRows = (rows) => rows.sort((a, b) => {
  if (a.received !== b.received) return a.received ? -1 : 1;
  const ta = a.received_at ? new Date(a.received_at).getTime() : 0;
  const tb = b.received_at ? new Date(b.received_at).getTime() : 0;
  if (ta !== tb) return ta - tb;
  return String(a.customer_code).localeCompare(String(b.customer_code));
});

/**
 * AWB mode: every parcel dispatched on the AWB, each marked received / missing.
 */
const buildForAwb = async (awbId) => {
  const { data: awb, error } = await supabaseAdmin.from('airway_bills').select('*').eq('id', awbId).single();
  if (error || !awb) {
    const err = new Error('Air waybill not found');
    err.status = 404;
    throw err;
  }

  const parcels = await fetchAll(() => supabaseAdmin
    .from('parcels')
    .select(PARCEL_SELECT)
    .eq('airway_bill_id', awbId)
    .order('created_at', { ascending: true }));

  const receipts = await firstReceipts(parcels.map((p) => p.id));
  const staffNames = await fetchStaffNames([...receipts.values()].map((r) => r.by));
  const rows = sortRows(parcels.map((p) => toRow(p, receipts.get(p.id), staffNames)));

  return {
    mode: 'awb',
    title: `Получено в Душанбе — AWB ${awb.awb_number}`,
    subtitle: `AWB ${awb.awb_number} · ${awb.departure_country || ''} · вылет ${awb.departure_date ? String(awb.departure_date).split('T')[0] : '—'}`,
    filename: `dushanbe-received-awb-${awb.awb_number}`,
    rows,
    summary: summarize(rows),
  };
};

/**
 * Period mode: parcels whose FIRST receipt in Dushanbe falls inside the period.
 */
const buildForPeriod = async (startDate, endDate) => {
  const from = `${startDate}T00:00:00.000Z`;
  const to = `${endDate}T23:59:59.999Z`;

  const inRange = await fetchAll(() => supabaseAdmin
    .from('parcel_status_history')
    .select('parcel_id')
    .in('status', RECEIVED_STATUSES)
    .gte('created_at', from)
    .lte('created_at', to));

  const candidateIds = [...new Set(inRange.map((r) => r.parcel_id))];
  const receipts = await firstReceipts(candidateIds);
  const fromMs = new Date(from).getTime();
  const toMs = new Date(to).getTime();
  const ids = candidateIds.filter((id) => {
    const r = receipts.get(id);
    if (!r) return false;
    const t = new Date(r.at).getTime();
    return t >= fromMs && t <= toMs;
  });

  const parcels = await fetchParcels(ids);
  const staffNames = await fetchStaffNames(ids.map((id) => receipts.get(id)?.by));
  const rows = sortRows(parcels.map((p) => toRow(p, receipts.get(p.id), staffNames)));

  return {
    mode: 'period',
    title: `Получено в Душанбе — ${startDate} … ${endDate}`,
    subtitle: `Период: ${startDate} — ${endDate}`,
    filename: `dushanbe-received-${startDate}-to-${endDate}`,
    rows,
    summary: summarize(rows),
  };
};

// ---------------------------------------------------------------- formatting

const fmtDateTime = (iso) => {
  if (!iso) return '';
  return new Date(iso).toLocaleString('ru-RU', {
    timeZone: 'Asia/Dushanbe',
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
};

const fmtWeight = (w) => (w == null ? '' : (Math.round(w * 1000) / 1000).toString());

const COLUMNS = [
  { header: '№', width: 5, value: (r, i) => i + 1 },
  { header: 'Трек-номер', width: 31, value: (r) => r.tracking_number },
  { header: 'Код клиента', short: 'Код', width: 14, value: (r) => r.customer_code },
  { header: 'Клиент', width: 28, value: (r) => r.customer_name },
  { header: 'Телефон', width: 19, value: (r) => r.phone },
  { header: 'Адрес доставки', width: 30, value: (r) => r.delivery_address },
  { header: 'Вес (кг)', width: 10, value: (r) => (r.weight == null ? '' : r.weight) },
  { header: 'AWB', width: 16, value: (r) => r.awb_number },
  { header: 'Склад отправки', width: 20, value: (r) => r.warehouse },
  { header: 'Статус', width: 20, value: (r) => r.status },
  { header: 'Получено в Душанбе', short: 'Получено', width: 20, value: (r) => (r.received ? (fmtDateTime(r.received_at) || 'да') : 'НЕ ПОЛУЧЕНО') },
  { header: 'Принял', width: 16, value: (r) => r.received_by },
];

const summaryLines = (data) => {
  const s = data.summary;
  if (data.mode === 'awb') {
    return [
      `Отправлено по AWB: ${s.total} шт. (${fmtWeight(s.totalWeight)} кг)`,
      `Получено в Душанбе: ${s.received} шт. (${fmtWeight(s.receivedWeight)} кг)`,
      `Не получено: ${s.missing} шт. (${fmtWeight(s.missingWeight)} кг)`,
    ];
  }
  return [`Получено в Душанбе: ${s.received} шт. (${fmtWeight(s.receivedWeight)} кг)`];
};

const generateExcel = async (data) => {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Cargo Express 66';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet('Получено в Душанбе');
  const lastCol = String.fromCharCode(64 + COLUMNS.length);

  sheet.mergeCells(`A1:${lastCol}1`);
  sheet.getCell('A1').value = `Cargo Express 66 — ${data.title}`;
  sheet.getCell('A1').font = { bold: true, size: 14, color: { argb: 'FF6997CF' } };
  sheet.getRow(1).height = 26;

  const lines = summaryLines(data);
  lines.forEach((line, i) => {
    const r = i + 2;
    sheet.mergeCells(`A${r}:${lastCol}${r}`);
    const cell = sheet.getCell(`A${r}`);
    cell.value = line;
    cell.font = { bold: true, size: 11, color: { argb: line.startsWith('Не получено') && data.summary.missing ? 'FFFE000D' : 'FF333333' } };
  });

  const headerRowNum = lines.length + 3;
  sheet.columns = COLUMNS.map((c) => ({ width: c.width }));
  const headerRow = sheet.getRow(headerRowNum);
  COLUMNS.forEach((c, i) => { headerRow.getCell(i + 1).value = c.header; });
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF6997CF' } };
  headerRow.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  headerRow.height = 22;

  data.rows.forEach((r, i) => {
    const row = sheet.getRow(headerRowNum + 1 + i);
    COLUMNS.forEach((c, ci) => { row.getCell(ci + 1).value = c.value(r, i); });
    if (!r.received) {
      row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFE5E6' } };
      row.getCell(11).font = { bold: true, color: { argb: 'FFFE000D' } };
    } else if (i % 2 === 0) {
      row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F8FF' } };
    }
    row.alignment = { vertical: 'middle' };
  });

  sheet.autoFilter = { from: { row: headerRowNum, column: 1 }, to: { row: headerRowNum, column: COLUMNS.length } };
  sheet.views = [{ state: 'frozen', ySplit: headerRowNum }];

  return workbook.xlsx.writeBuffer();
};

const generateCSV = (data) => {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [
    `# Cargo Express 66 — ${data.title}`,
    ...summaryLines(data).map((l) => `# ${l}`),
    COLUMNS.map((c) => esc(c.header)).join(','),
    ...data.rows.map((r, i) => COLUMNS.map((c) => esc(c.value(r, i))).join(',')),
  ];
  // BOM so Excel opens Cyrillic correctly.
  return '﻿' + lines.join('\n');
};

const FONT_DIR = path.join(path.dirname(require.resolve('dejavu-fonts-ttf/package.json')), 'ttf');
const FONT_REGULAR = path.join(FONT_DIR, 'DejaVuSans.ttf');
const FONT_BOLD = path.join(FONT_DIR, 'DejaVuSans-Bold.ttf');

const generatePDF = (data) => new Promise((resolve, reject) => {
  const doc = new PDFDocument({ margin: 20, size: 'A4', layout: 'landscape' });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  doc.on('end', () => resolve(Buffer.concat(chunks)));
  doc.on('error', reject);

  // Cyrillic-capable font; fall back to Helvetica if the package is missing.
  const hasFont = fs.existsSync(FONT_REGULAR) && fs.existsSync(FONT_BOLD);
  if (hasFont) {
    doc.registerFont('R', FONT_REGULAR);
    doc.registerFont('B', FONT_BOLD);
  }
  const R = hasFont ? 'R' : 'Helvetica';
  const B = hasFont ? 'B' : 'Helvetica-Bold';

  const BLUE = '#6997CF';
  const RED = '#FE000D';
  const DARK = '#333333';
  const pageW = doc.page.width;
  const startX = 20;
  const tableW = pageW - 40;

  doc.rect(0, 0, pageW, 62).fill(BLUE);
  doc.fillColor('#FFFFFF').font(B).fontSize(17).text('Cargo Express 66', startX, 12);
  doc.font(R).fontSize(10).text(data.title, startX, 36);

  let y = 74;
  summaryLines(data).forEach((line) => {
    const isMissing = line.startsWith('Не получено') && data.summary.missing;
    doc.fillColor(isMissing ? RED : DARK).font(B).fontSize(10).text(line, startX, y);
    y += 15;
  });
  y += 6;

  // widths in proportion to the Excel column widths
  const pdfCols = COLUMNS.filter((c) => c.header !== 'Склад отправки');
  const totalUnits = pdfCols.reduce((s, c) => s + c.width, 0);
  const widths = pdfCols.map((c) => (c.width / totalUnits) * tableW);

  const drawHeader = () => {
    doc.rect(startX, y, tableW, 18).fill(BLUE);
    doc.fillColor('#FFFFFF').font(B).fontSize(7);
    let x = startX + 2;
    pdfCols.forEach((c, i) => {
      doc.text(c.short || c.header, x, y + 5, { width: widths[i] - 4, height: 9, ellipsis: true });
      x += widths[i];
    });
    y += 20;
  };

  drawHeader();
  const rowH = 16;
  data.rows.forEach((r, i) => {
    if (y > doc.page.height - 40) {
      doc.addPage({ layout: 'landscape', margin: 20 });
      y = 20;
      drawHeader();
    }
    if (!r.received) doc.rect(startX, y - 2, tableW, rowH).fill('#FFE5E6');
    else if (i % 2 === 0) doc.rect(startX, y - 2, tableW, rowH).fill('#F5F8FF');

    let x = startX + 2;
    pdfCols.forEach((c, ci) => {
      const isStatusCell = c.header === 'Получено в Душанбе' && !r.received;
      doc.fillColor(isStatusCell ? RED : DARK).font(isStatusCell ? B : R).fontSize(7);
      doc.text(String(c.value(r, i) ?? ''), x, y + 2, { width: widths[ci] - 4, height: 9, ellipsis: true });
      x += widths[ci];
    });
    y += rowH;
  });

  doc.fillColor('#888888').font(R).fontSize(8)
    .text(`Сформировано: ${fmtDateTime(new Date().toISOString())} (Душанбе)`, startX, doc.page.height - 28, { lineBreak: false });
  doc.end();
});

module.exports = {
  RECEIVED_STATUSES,
  buildForAwb,
  buildForPeriod,
  generateExcel,
  generateCSV,
  generatePDF,
};
