const { validationResult } = require('express-validator');
const { supabaseAdmin } = require('../config/supabase');
const { uploadToCloudinary } = require('../utils/cloudinaryUtils');
const parcelService = require('../services/parcelService');
const notificationService = require('../services/notificationService');
const { filterPayload } = require('../utils/schema');

const VALID_STATUSES = [
  'awaiting_arrival',
  'received_at_warehouse',
  'processing',
  'assigned_to_flight',
  'dispatched',
  'in_transit',
  'arrived_in_dushanbe',
  'customs_clearance',
  'ready_for_pickup',
  'delivered',
  'unknown_recipient',
  'cancelled',
];

// Statuses a Dushanbe sorting operator may set (destination-side only).
const DUSHANBE_OPERATOR_STATUSES = [
  'arrived_in_dushanbe',
  'customs_clearance',
  'ready_for_pickup',
  'delivered',
];

const LOOKUP_PARCEL_SELECT = `*,
  customers(id, customer_code, first_name, last_name, middle_name, phone, email, delivery_address),
  warehouses(id, name, country, city),
  airway_bills(id, awb_number, status, departure_country, departure_date, arrival_date),
  parcel_status_history(id, status, notes, created_at),
  parcel_services(id, cost, additional_services(id, name, description))`;

/**
 * GET /api/parcels — list parcels
 * Admin/warehouse: all parcels with filters
 * Customer: own parcels only
 */
const list = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page || '1', 10);
    const rawLimit = req.query.limit || req.query.per_page;
    let limit;
    if (rawLimit === 'all' || rawLimit === '0' || rawLimit === '-1') {
      limit = 10000;
    } else if (rawLimit) {
      limit = parseInt(rawLimit, 10);
    } else if (req.user.role === 'customer') {
      limit = 1000;
    } else {
      limit = 20;
    }
    const offset = (page - 1) * limit;

    let query = supabaseAdmin
      .from('parcels')
      .select(
        `*,
        customers(id, customer_code, first_name, last_name, email),
        warehouses(id, name, country),
        airway_bills(id, awb_number, status),
        parcel_services(id, cost, additional_services(id, name, description))`,
        { count: 'exact' }
      )
      .order('created_at', { ascending: false });

    // Non-admin: only own parcels
    if (req.user.role === 'customer') {
      query = query.eq('customer_id', req.user.id);
    }

    // Filters
    if (req.query.status) query = query.eq('status', req.query.status);
    if (req.query.warehouse_id) query = query.eq('warehouse_id', req.query.warehouse_id);
    if (req.query.customer_id && req.user.role === 'admin') {
      query = query.eq('customer_id', req.query.customer_id);
    }
    if (req.query.search) {
      // Strip characters that have special meaning in PostgREST filter syntax
      const term = String(req.query.search).replace(/[,()*%\\]/g, ' ').trim();
      if (term) {
        const tokens = term.toLowerCase().split(/\s+/).filter(Boolean);
        // Find customers by name / customer ID / phone / email (all tokens must match)
        const { data: candidates } = await supabaseAdmin
          .from('customers')
          .select('id, customer_code, first_name, last_name, middle_name, phone, email')
          .or(['first_name', 'last_name', 'middle_name', 'customer_code', 'phone', 'email']
            .map((f) => `${f}.ilike.%${tokens[0]}%`).join(','))
          .limit(500);
        const customerIds = (candidates || [])
          .filter((c) => {
            const hay = [c.first_name, c.last_name, c.middle_name, c.customer_code, c.phone, c.email]
              .filter(Boolean).join(' ').toLowerCase();
            return tokens.every((t) => hay.includes(t));
          })
          .map((c) => c.id);
        const conds = [`tracking_number.ilike.%${term}%`];
        if (customerIds.length) conds.push(`customer_id.in.(${customerIds.join(',')})`);
        query = query.or(conds.join(','));
      }
    }

    query = query.range(offset, offset + limit - 1);

    const { data, error, count } = await query;
    if (error) throw error;

    res.json({ data, pagination: { page, limit, total: count } });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/parcels/:id
 */
const getById = async (req, res, next) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('parcels')
      .select(
        `*,
        customers(id, customer_code, first_name, last_name, email, phone),
        warehouses(id, name, country, city, address),
        airway_bills(id, awb_number, status, departure_country),
        parcel_status_history(id, status, notes, changed_by, created_at),
        parcel_services(id, cost, additional_services(id, name, description))`
      )
      .eq('id', req.params.id)
      .single();

    if (error || !data) return res.status(404).json({ error: 'Parcel not found' });

    // Non-admin: only own parcels
    if (req.user.role === 'customer' && data.customer_id !== req.user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    res.json({ data });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/parcels — warehouse/admin create parcel
 */
const create = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(422).json({ error: 'Validation failed', details: errors.array() });
    }

    const {
      tracking_number,
      customer_id,
      warehouse_id,
      weight,
      dimensions,
      declared_value,
      notes,
      service_ids,
      recipient_name,
      product_description,
      product_link,
      destination_country,
      recipient_is_customer,
    } = req.body;

    // Upload photos if provided
    const photoUrls = [];
    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        const base64 = file.buffer.toString('base64');
        const dataUri = `data:${file.mimetype};base64,${base64}`;
        const result = await uploadToCloudinary(dataUri, 'parcels');
        photoUrls.push(result.secure_url);
      }
    }

    const parcel = await parcelService.createParcel({
      tracking_number: tracking_number.trim(),
      customer_id: customer_id || null,
      warehouse_id,
      weight: weight ? parseFloat(weight) : null,
      dimensions: dimensions || null,
      declared_value: declared_value ? parseFloat(declared_value) : null,
      notes: notes || null,
      photos: photoUrls,
      service_ids: service_ids ? (typeof service_ids === 'string' ? JSON.parse(service_ids) : service_ids) : [],
      changed_by: req.user.id,
      recipient_name: recipient_name || null,
      product_description: product_description || null,
      product_link: product_link || null,
      destination_country: destination_country || 'Таджикистан',
      recipient_is_customer: recipient_is_customer !== undefined ? (recipient_is_customer === 'true' || recipient_is_customer === true) : false,
    });

    res.status(201).json({ data: parcel });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/parcels/:id
 */
const update = async (req, res, next) => {
  try {
    const { data: existing, error: fetchError } = await supabaseAdmin
      .from('parcels')
      .select('*')
      .eq('id', req.params.id)
      .single();

    if (fetchError || !existing) return res.status(404).json({ error: 'Parcel not found' });

    const {
      tracking_number,
      customer_id,
      warehouse_id,
      weight,
      dimensions,
      declared_value,
      notes,
      arrival_date,
      shipment_date,
      delivery_date,
      recipient_name,
      product_description,
      product_link,
      destination_country,
      recipient_is_customer,
    } = req.body;

    const updates = {};
    if (tracking_number !== undefined) updates.tracking_number = tracking_number.trim();
    if (customer_id !== undefined) updates.customer_id = customer_id;
    if (warehouse_id !== undefined) updates.warehouse_id = warehouse_id;
    if (weight !== undefined) updates.weight = parseFloat(weight);
    if (dimensions !== undefined) updates.dimensions = dimensions;
    if (declared_value !== undefined) updates.declared_value = parseFloat(declared_value);
    if (notes !== undefined) updates.notes = notes;
    if (arrival_date !== undefined && arrival_date !== null && arrival_date !== '') updates.arrival_date = arrival_date;
    if (shipment_date !== undefined && shipment_date !== null && shipment_date !== '') updates.shipment_date = shipment_date;
    if (delivery_date !== undefined && delivery_date !== null && delivery_date !== '') updates.delivery_date = delivery_date;
    if (recipient_name !== undefined) updates.recipient_name = recipient_name;
    if (product_description !== undefined) updates.product_description = product_description;
    if (product_link !== undefined) updates.product_link = product_link;
    if (destination_country !== undefined) updates.destination_country = destination_country;
    if (recipient_is_customer !== undefined) updates.recipient_is_customer = (recipient_is_customer === 'true' || recipient_is_customer === true);

    // Safeguard: created_at must NEVER be modified on update
    delete updates.created_at;

    // Handle new photos
    let existingPhotos = existing.photos || [];
    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        const base64 = file.buffer.toString('base64');
        const dataUri = `data:${file.mimetype};base64,${base64}`;
        const result = await uploadToCloudinary(dataUri, 'parcels');
        existingPhotos.push(result.secure_url);
      }
      updates.photos = existingPhotos;
    }

    // Remove photos if specified
    if (req.body.remove_photos) {
      const toRemove = JSON.parse(req.body.remove_photos);
      updates.photos = existingPhotos.filter((p) => !toRemove.includes(p));
    }

    // Auto-transition status if customer is assigned to unknown recipient
    let autoLinked = false;
    if (customer_id && !existing.customer_id && existing.status === 'unknown_recipient') {
      updates.status = 'received_at_warehouse';
      autoLinked = true;
    }

    // Recalculate costs if weight, declared_value, or warehouse_id changed
    if (weight !== undefined || declared_value !== undefined || warehouse_id !== undefined || req.body.service_ids !== undefined) {
      let serviceIds = [];
      if (req.body.service_ids !== undefined) {
        serviceIds = Array.isArray(req.body.service_ids) ? req.body.service_ids : JSON.parse(req.body.service_ids);
      } else {
        const { data: currentServices } = await supabaseAdmin
          .from('parcel_services')
          .select('service_id')
          .eq('parcel_id', req.params.id);
        if (currentServices) {
          serviceIds = currentServices.map(s => s.service_id);
        }
      }

      const pWeight = weight !== undefined ? parseFloat(weight) : existing.weight;
      const pDeclaredValue = declared_value !== undefined ? parseFloat(declared_value) : existing.declared_value;
      const pWarehouseId = warehouse_id !== undefined ? warehouse_id : existing.warehouse_id;

      const parcelService = require('../services/parcelService');
      try {
        const costs = await parcelService.computeCosts({
          warehouse_id: pWarehouseId,
          weight: pWeight,
          declared_value: pDeclaredValue,
          service_ids: serviceIds
        });

        updates.insurance_cost = costs.insurance_cost;
        updates.additional_services_cost = costs.additional_services_cost;
        updates.total_cost = costs.total_cost;

        // If service_ids was passed, update the parcel_services relation
        if (req.body.service_ids !== undefined) {
          await supabaseAdmin
            .from('parcel_services')
            .delete()
            .eq('parcel_id', req.params.id);

          if (costs.service_details.length > 0) {
            const serviceRows = costs.service_details.map((s) => ({
              parcel_id: req.params.id,
              service_id: s.service_id,
              cost: s.cost,
            }));
            await supabaseAdmin.from('parcel_services').insert(serviceRows);
          }
        }
      } catch (costErr) {
        console.error('Failed to recalculate parcel costs on update:', costErr);
      }
    }

    const filteredUpdates = await filterPayload('parcels', updates);

    const { data, error } = await supabaseAdmin
      .from('parcels')
      .update(filteredUpdates)
      .eq('id', req.params.id)
      .select('*, customers(id, customer_code, first_name, last_name), warehouses(id, name, country)')
      .single();

    if (error) throw error;

    // Sync updates back to tracking_numbers table if it exists
    if (data && data.tracking_number) {
      const trackingUpdates = {};
      if (recipient_name !== undefined) trackingUpdates.recipient_name = recipient_name;
      if (product_description !== undefined) trackingUpdates.product_description = product_description;
      if (product_link !== undefined) trackingUpdates.product_link = product_link;
      if (destination_country !== undefined) trackingUpdates.destination_country = destination_country;
      if (recipient_is_customer !== undefined) trackingUpdates.recipient_is_customer = (recipient_is_customer === 'true' || recipient_is_customer === true);

      if (Object.keys(trackingUpdates).length > 0) {
        const filteredTrackingUpdates = await filterPayload('tracking_numbers', trackingUpdates);
        if (Object.keys(filteredTrackingUpdates).length > 0) {
          // Tolerant matching: the tracking_numbers row may hold the customer's
          // shorter number while the parcel holds the longer scanned code.
          const trackingRow = await parcelService.findTrackingRecord(
            data.tracking_number,
            { select: 'id' }
          );
          if (trackingRow) {
            await supabaseAdmin
              .from('tracking_numbers')
              .update(filteredTrackingUpdates)
              .eq('id', trackingRow.id);
          }
        }
      }
    }

    if (autoLinked) {
      // Clean up previous unknown recipient history entries
      await supabaseAdmin
        .from('parcel_status_history')
        .update({ status: 'received_at_warehouse' })
        .eq('parcel_id', req.params.id)
        .eq('status', 'unknown_recipient');

      // Add a status history entry for the assignment
      await supabaseAdmin.from('parcel_status_history').insert({
        parcel_id: req.params.id,
        status: 'received_at_warehouse',
        notes: 'Customer assigned by admin',
        changed_by: req.user.id
      });
    }

    res.json({ data });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/parcels/:id/status
 */
const updateStatus = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(422).json({ error: 'Validation failed', details: errors.array() });
    }

    const { status, notes } = req.body;

    if (!VALID_STATUSES.includes(status)) {
      return res.status(422).json({ error: `Invalid status. Valid: ${VALID_STATUSES.join(', ')}` });
    }

    if (req.user.role === 'dushanbe_operator' && !DUSHANBE_OPERATOR_STATUSES.includes(status)) {
      return res.status(403).json({
        error: `Dushanbe operator can only set: ${DUSHANBE_OPERATOR_STATUSES.join(', ')}`,
      });
    }

    const { data: existing, error: fetchError } = await supabaseAdmin
      .from('parcels')
      .select('*')
      .eq('id', req.params.id)
      .single();

    if (fetchError || !existing) return res.status(404).json({ error: 'Parcel not found' });

    // If the parcel has a customer, its status cannot be "unknown_recipient"
    let targetStatus = status;
    if (targetStatus === 'unknown_recipient' && existing.customer_id) {
      targetStatus = 'received_at_warehouse';
    }

    // If status is identical, do NOT alter dates or create duplicate history
    if (existing.status === targetStatus) {
      const { data: currentParcel } = await supabaseAdmin
        .from('parcels')
        .select('*, customers(id, customer_code, first_name, last_name, email)')
        .eq('id', req.params.id)
        .single();
      return res.json({ data: currentParcel || existing });
    }

    // If previous status was unknown_recipient and new status is different, clean up history
    const isTransitioningFromUnknown = existing.status === 'unknown_recipient' && targetStatus !== 'unknown_recipient';

    // Update parcel status — PRESERVE existing dates, only set if previously null
    const statusUpdates = { status: targetStatus };
    if (targetStatus === 'delivered' && !existing.delivery_date) {
      statusUpdates.delivery_date = new Date().toISOString();
    }
    if (targetStatus === 'received_at_warehouse' && !existing.arrival_date) {
      statusUpdates.arrival_date = new Date().toISOString();
    }
    if (targetStatus === 'dispatched' && !existing.shipment_date) {
      statusUpdates.shipment_date = new Date().toISOString();
    }

    const { data: updatedParcel, error: updateError } = await supabaseAdmin
      .from('parcels')
      .update(statusUpdates)
      .eq('id', req.params.id)
      .select('*, customers(id, customer_code, first_name, last_name, email)')
      .single();

    if (updateError) throw updateError;

    if (isTransitioningFromUnknown) {
      // Clean up previous unknown recipient history entries
      await supabaseAdmin
        .from('parcel_status_history')
        .update({ status: 'received_at_warehouse' })
        .eq('parcel_id', req.params.id)
        .eq('status', 'unknown_recipient');
    }

    // Record in history
    await supabaseAdmin.from('parcel_status_history').insert({
      parcel_id: req.params.id,
      status: targetStatus,
      notes: notes || null,
      changed_by: req.user.id,
    });

    // Send notification if customer is assigned
    if (updatedParcel.customer_id) {
      await notificationService.notifyParcelStatus(updatedParcel, targetStatus);
    }

    res.json({ data: updatedParcel });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/parcels/scan/:tracking_number — warehouse fast scan
 */
const scan = async (req, res, next) => {
  try {
    const { tracking_number } = req.params;
    const result = await parcelService.handleScan(tracking_number.trim(), req.user);
    res.json({ data: result });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/parcels/lookup/:tracking_number — Dushanbe sorting lookup.
 * Returns the parcel with full recipient data (name, customer code, phone,
 * delivery address), weight, AWB and history. If no parcel exists yet but a
 * client registered the number, returns that registration with its customer.
 */
const lookup = async (req, res, next) => {
  try {
    const trackingNumber = String(req.params.tracking_number || '').trim();
    if (!trackingNumber) return res.status(422).json({ error: 'Tracking number is required' });

    const parcel = await parcelService.findParcelByTracking(trackingNumber, LOOKUP_PARCEL_SELECT);
    if (parcel) {
      if (Array.isArray(parcel.parcel_status_history)) {
        parcel.parcel_status_history.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      }
      return res.json({ data: { found: true, parcel } });
    }

    const trackingRecord = await parcelService.findTrackingRecord(trackingNumber, {
      select: '*, customers(id, customer_code, first_name, last_name, middle_name, phone, email, delivery_address)',
    });

    return res.status(404).json({
      error: 'Parcel not found',
      data: { found: false, tracking_record: trackingRecord || null },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/parcels/track/:tracking_number — public tracking
 */
const getByTrackingNumber = async (req, res, next) => {
  try {
    const { tracking_number } = req.params;
    // Tolerant matching: the public 12-digit FedEx number must resolve even when
    // the warehouse scanner stored a longer code (or vice versa).
    const parcel = await parcelService.findParcelByTracking(tracking_number, `
        *,
        customers(id, customer_code, first_name, last_name),
        warehouses(name),
        parcel_status_history(status, notes, created_at)
      `);

    if (!parcel) {
      return res.status(404).json({ error: 'Parcel not found' });
    }

    // Format response to match what the frontend expects
    const formattedParcel = {
      id: parcel.id,
      tracking_number: parcel.tracking_number,
      status: parcel.status,
      weight: parcel.weight,
      warehouse_name: parcel.warehouses ? parcel.warehouses.name : null,
      arrival_date: parcel.arrival_date,
      updated_at: parcel.updated_at,
      customer: parcel.customers ? {
        id: parcel.customers.id,
        customer_code: parcel.customers.customer_code,
        first_name: parcel.customers.first_name,
        last_name: parcel.customers.last_name
      } : null,
      status_history: (parcel.parcel_status_history || []).map(h => ({
        status: h.status,
        note: h.notes,
        created_at: h.created_at
      })).sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    };

    res.json(formattedParcel);
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/parcels/:id — admin only
 */
const remove = async (req, res, next) => {
  try {
    const { error } = await supabaseAdmin
      .from('parcels')
      .delete()
      .eq('id', req.params.id);

    if (error) throw error;
    res.json({ message: 'Parcel deleted' });
  } catch (err) {
    next(err);
  }
};

module.exports = { list, getById, create, update, updateStatus, scan, lookup, getByTrackingNumber, remove };
