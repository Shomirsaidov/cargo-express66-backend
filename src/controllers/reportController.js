const reportService = require('../services/reportService');
const dushanbeReport = require('../services/dushanbeReportService');

/**
 * GET /api/reports/weekly?format=excel|csv|pdf&start_date=YYYY-MM-DD&end_date=YYYY-MM-DD
 */
const generateWeeklyReport = async (req, res, next) => {
  try {
    const format = (req.query.format || 'excel').toLowerCase();
    const validFormats = ['excel', 'csv', 'pdf'];

    if (!validFormats.includes(format)) {
      return res.status(422).json({ error: `Invalid format. Use: ${validFormats.join(', ')}` });
    }

    // Default: current week
    let startDate = req.query.start_date;
    let endDate = req.query.end_date;

    if (!startDate || !endDate) {
      const now = new Date();
      const dayOfWeek = now.getDay();
      const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
      const monday = new Date(now);
      monday.setDate(now.getDate() + diffToMonday);
      const sunday = new Date(monday);
      sunday.setDate(monday.getDate() + 6);

      startDate = monday.toISOString().split('T')[0];
      endDate = sunday.toISOString().split('T')[0];
    }

    const reportData = await reportService.buildWeeklyReportData(startDate, endDate);

    const filename = `weekly-report-${startDate}-to-${endDate}`;

    if (format === 'excel') {
      const buffer = await reportService.generateExcel(reportData);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}.xlsx"`);
      return res.send(buffer);
    }

    if (format === 'csv') {
      const csvString = await reportService.generateCSV(reportData);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
      return res.send(csvString);
    }

    if (format === 'pdf') {
      const buffer = await reportService.generatePDF(reportData, startDate, endDate);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}.pdf"`);
      return res.send(buffer);
    }
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/reports/awb/:id?format=excel|csv|pdf
 */
const generateAwbReport = async (req, res, next) => {
  try {
    const format = (req.query.format || 'excel').toLowerCase();
    const validFormats = ['excel', 'csv', 'pdf'];

    if (!validFormats.includes(format)) {
      return res.status(422).json({ error: `Invalid format. Use: ${validFormats.join(', ')}` });
    }

    const reportData = await reportService.buildAwbReportData(req.params.id);

    const filename = `awb-report-${reportData.awb.awb_number}`;

    if (format === 'excel') {
      const buffer = await reportService.generateExcel(reportData);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}.xlsx"`);
      return res.send(buffer);
    }

    if (format === 'csv') {
      const csvString = await reportService.generateCSV(reportData);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
      return res.send(csvString);
    }

    if (format === 'pdf') {
      const buffer = await reportService.generatePDF(reportData, reportData.startDate, reportData.endDate);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}.pdf"`);
      return res.send(buffer);
    }
  } catch (err) {
    next(err);
  }
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * GET /api/reports/dushanbe-received?format=excel|csv|pdf|json
 *   &awb_id=<uuid>                         — reconcile one AWB (received vs missing)
 *   &start_date=YYYY-MM-DD&end_date=...    — parcels first received in the period
 */
const generateDushanbeReceivedReport = async (req, res, next) => {
  try {
    const format = (req.query.format || 'excel').toLowerCase();
    const validFormats = ['excel', 'csv', 'pdf', 'json'];
    if (!validFormats.includes(format)) {
      return res.status(422).json({ error: `Invalid format. Use: ${validFormats.join(', ')}` });
    }

    let data;
    if (req.query.awb_id) {
      data = await dushanbeReport.buildForAwb(req.query.awb_id);
    } else {
      const today = new Date().toISOString().split('T')[0];
      const startDate = req.query.start_date || today;
      const endDate = req.query.end_date || startDate;
      if (!DATE_RE.test(startDate) || !DATE_RE.test(endDate)) {
        return res.status(422).json({ error: 'Dates must be YYYY-MM-DD' });
      }
      if (startDate > endDate) {
        return res.status(422).json({ error: 'start_date must not be after end_date' });
      }
      data = await dushanbeReport.buildForPeriod(startDate, endDate);
    }

    if (format === 'json') {
      return res.json({ data: { title: data.title, mode: data.mode, summary: data.summary, rows: data.rows } });
    }
    if (format === 'excel') {
      const buffer = await dushanbeReport.generateExcel(data);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${data.filename}.xlsx"`);
      return res.send(Buffer.from(buffer));
    }
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${data.filename}.csv"`);
      return res.send(dushanbeReport.generateCSV(data));
    }
    const pdf = await dushanbeReport.generatePDF(data);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${data.filename}.pdf"`);
    return res.send(pdf);
  } catch (err) {
    next(err);
  }
};

module.exports = { generateWeeklyReport, generateAwbReport, generateDushanbeReceivedReport };
