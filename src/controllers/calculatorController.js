const { validationResult } = require('express-validator');
const { supabaseAdmin } = require('../config/supabase');
const { getActiveTariffByCountry } = require('../services/parcelService');

/**
 * POST /api/calculator/calculate
 * Body: { country, weight, service_ids: [] }
 */
const calculate = async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(422).json({ error: 'Validation failed', details: errors.array() });
    }

    const { country, weight, service_ids = [], item_type = 'regular' } = req.body;
    // Under 1 kg is billed as 1 kg; 1 kg and above is billed by exact actual weight
    const rawWeight = parseFloat(weight || 0);
    const weightKg = rawWeight > 0 && rawWeight < 1 ? 1 : rawWeight;

    const tariff = await getActiveTariffByCountry(country);

    const baseRate = Number(tariff.price_per_kg);
    const minimumCharge = Number(tariff.minimum_charge || 0);

    // Merge default tech rates with database-configured tech rates
    let techRates = {
      macbook: 100,
      laptop: 100,
      iphone: 100,
      watch: 30,
      ipad: 70,
      airpods: 20,
      meta_glasses: 20,
      airpods_max: 25,
      ebook: 15
    };

    if (tariff.tech_rates && typeof tariff.tech_rates === 'object') {
      techRates = { ...techRates, ...tariff.tech_rates };
    }

    // Base delivery cost calculation
    let baseCost = 0;
    if (item_type && techRates[item_type]) {
      baseCost = techRates[item_type];
    } else {
      let rate = baseRate;
      if (weightKg >= 1000) {
        rate = Math.max(1, baseRate - 5); // Example: $16 -> $11 ($5 discount)
      } else if (weightKg >= 100) {
        rate = Math.max(1, baseRate - 1); // Example: $16 -> $15 ($1 discount)
      }
      baseCost = weightKg * rate;
    }

    // Calculate additional services cost
    let servicesCost = 0;
    const serviceDetails = [];

    if (service_ids.length > 0) {
      const { data: services, error: serviceError } = await supabaseAdmin
        .from('additional_services')
        .select('*')
        .in('id', service_ids)
        .eq('is_active', true);

      if (!serviceError && services) {
        for (const service of services) {
          let cost = 0;
          if (service.price_type === 'fixed') {
            cost = parseFloat(service.price || 0);
          } else if (service.price_type === 'percentage') {
            const pct = parseFloat(service.percentage || 0);
            cost = (baseCost * pct) / 100;
            if (service.minimum_fee && cost < parseFloat(service.minimum_fee)) {
              cost = parseFloat(service.minimum_fee);
            }
          }
          servicesCost += cost;
          serviceDetails.push({ service_id: service.id, name: service.name, cost: parseFloat(cost.toFixed(2)) });
        }
      }
    }

    const totalCost = baseCost + servicesCost;

    res.json({
      data: {
        country,
        weight: weightKg,
        tariff: {
          id: tariff.id,
          price_per_kg: tariff.price_per_kg,
          minimum_charge: tariff.minimum_charge,
          delivery_time: tariff.delivery_time,
        },
        delivery_cost: parseFloat(baseCost.toFixed(2)),
        services_cost: parseFloat(servicesCost.toFixed(2)),
        services: serviceDetails,
        total_cost: parseFloat(totalCost.toFixed(2)),
      },
    });
  } catch (err) {
    next(err);
  }
};

module.exports = { calculate };
