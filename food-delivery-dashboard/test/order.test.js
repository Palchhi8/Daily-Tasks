/**
 * Automated CI Test Suite for Food Delivery Dashboard
 * Runs with Node.js built-in test runner (`node --test`).
 *
 * Supports:
 * - Real MongoDB instance when `CI_MONGODB_URI` is provided (e.g., GitHub Actions service container)
 * - Fast isolated in-memory Order repository stub when running without an external DB
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const app = require('../src/app');
const Order = require('../src/models/Order');
const { ALLOWED_TRANSITIONS, resetSeedData } = require('../src/controllers/orderController');
const {
  orderParamsSchema,
  orderStatusUpdateSchema,
  orderEtaUpdateSchema
} = require('../src/validators/orderValidators');

const USE_REAL_MONGO = Boolean(process.env.CI_MONGODB_URI);

function createSeedOrderDocs() {
  return {
    ord_pizza_101: {
      orderId: 'ord_pizza_101',
      restaurant: { name: 'Bella Napoli Woodfired Pizza', address: '742 Evergreen Terrace' },
      customer: {
        name: 'Homer Simpson',
        email: 'homer@springfield.net',
        phone: '+1-555-0147',
        deliveryAddress: '742 Evergreen Terrace'
      },
      items: [{ name: 'Large Margherita Pizza', quantity: 2, price: 18.5 }],
      totalAmount: 37.0,
      status: 'PREPARING',
      timeline: [
        { status: 'PLACED', timestamp: new Date(), note: 'Order placed' },
        { status: 'CONFIRMED', timestamp: new Date(), note: 'Kitchen accepted' },
        { status: 'PREPARING', timestamp: new Date(), note: 'Baking in oven' }
      ],
      courier: {
        name: 'Carlos Ruiz',
        phone: '+1-555-0819',
        vehicleType: 'E_BIKE',
        currentLocation: { latitude: 37.7749, longitude: -122.4194 }
      },
      eta: {
        estimatedDeliveryTime: new Date(Date.now() + 20 * 60000),
        estimatedMinutesRemaining: 20,
        trafficDelayMinutes: 0,
        delayReason: null,
        lastUpdatedAt: new Date()
      }
    },
    ord_sushi_202: {
      orderId: 'ord_sushi_202',
      restaurant: { name: 'Sakura Sushi Bar', address: '100 Ocean Blvd' },
      customer: {
        name: 'Lisa Simpson',
        email: 'lisa@springfield.edu',
        phone: '+1-555-0182',
        deliveryAddress: '742 Evergreen Terrace'
      },
      items: [{ name: 'Avocado Roll', quantity: 2, price: 8.0 }],
      totalAmount: 16.0,
      status: 'DELIVERED',
      timeline: [{ status: 'DELIVERED', timestamp: new Date(), note: 'Delivered' }],
      courier: {
        name: 'Apu Nahasapeemapetilon',
        phone: '+1-555-0333',
        vehicleType: 'SCOOTER',
        currentLocation: { latitude: 37.7833, longitude: -122.4167 }
      },
      eta: {
        estimatedDeliveryTime: new Date(),
        estimatedMinutesRemaining: 0,
        trafficDelayMinutes: 0,
        delayReason: null,
        lastUpdatedAt: new Date()
      }
    }
  };
}

describe('Food Delivery Dashboard — Unit Tests (Validators & State Machine)', () => {
  it('accepts valid orderId format and rejects invalid characters', () => {
    const valid = orderParamsSchema.safeParse({ orderId: 'ord_pizza_101' });
    assert.equal(valid.success, true);

    const invalid = orderParamsSchema.safeParse({ orderId: 'INVALID_ID!@#' });
    assert.equal(invalid.success, false);
  });

  it('rejects unrecognized order status enum values', () => {
    const result = orderStatusUpdateSchema.safeParse({
      status: 'COOKING_IN_OVEN',
      note: 'Invalid status'
    });
    assert.equal(result.success, false);
  });

  it('rejects negative delivery ETA and out-of-range traffic delays', () => {
    const negativeEta = orderEtaUpdateSchema.safeParse({
      estimatedMinutesRemaining: -10,
      trafficDelayMinutes: 5
    });
    assert.equal(negativeEta.success, false, 'Negative estimatedMinutesRemaining must fail validation');

    const excessiveEta = orderEtaUpdateSchema.safeParse({
      estimatedMinutesRemaining: 450,
      trafficDelayMinutes: 0
    });
    assert.equal(excessiveEta.success, false, 'ETA exceeding 300 minutes must fail validation');
  });

  it('rejects out-of-bounds courier GPS coordinates', () => {
    const badCoords = orderEtaUpdateSchema.safeParse({
      estimatedMinutesRemaining: 12,
      courierLocation: { latitude: 125.5, longitude: -122.4 }
    });
    assert.equal(badCoords.success, false);
  });

  it('enforces finite state machine rules and terminal states', () => {
    assert.deepEqual(ALLOWED_TRANSITIONS.PREPARING, ['OUT_FOR_DELIVERY', 'CANCELLED']);
    assert.deepEqual(ALLOWED_TRANSITIONS.DELIVERED, []);
    assert.deepEqual(ALLOWED_TRANSITIONS.CANCELLED, []);
  });
});

describe('Food Delivery Dashboard — Express API Integration Tests', () => {
  let server;
  let baseUrl;
  let originalFindOne;
  let memoryStore;

  before(async () => {
    if (USE_REAL_MONGO) {
      await mongoose.connect(process.env.CI_MONGODB_URI, {
        serverSelectionTimeoutMS: 10000
      });
    } else {
      originalFindOne = Order.findOne;
      Order.findOne = async ({ orderId }) => {
        const doc = memoryStore[orderId];
        if (!doc) return null;
        doc.save = async () => doc;
        return doc;
      };
    }

    server = app.listen(0);
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  beforeEach(async () => {
    if (USE_REAL_MONGO) {
      await resetSeedData();
    } else {
      memoryStore = createSeedOrderDocs();
    }
  });

  after(async () => {
    if (!USE_REAL_MONGO && originalFindOne) {
      Order.findOne = originalFindOne;
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (USE_REAL_MONGO) {
      await mongoose.connection.close();
    }
  });

  async function api(method, path, body = null) {
    const options = {
      method,
      headers: { 'Content-Type': 'application/json' }
    };
    if (body) options.body = JSON.stringify(body);
    const res = await fetch(`${baseUrl}${path}`, options);
    const json = await res.json();
    return { status: res.status, headers: res.headers, json };
  }

  it('GET /api/orders/:orderId returns live tracking data and X-Request-Id header', async () => {
    const { status, headers, json } = await api('GET', '/api/orders/ord_pizza_101');
    assert.equal(status, 200);
    assert.ok(headers.get('x-request-id'), 'Response must include X-Request-Id header');
    assert.equal(json.success, true);
    assert.equal(json.data.orderId, 'ord_pizza_101');
    assert.equal(json.data.status, 'PREPARING');
  });

  it('PATCH /api/orders/:orderId/status transitions PREPARING -> OUT_FOR_DELIVERY and DELIVERED', async () => {
    const outRes = await api('PATCH', '/api/orders/ord_pizza_101/status', {
      status: 'OUT_FOR_DELIVERY',
      note: 'Driver left restaurant',
      courier: {
        name: 'Carlos Ruiz',
        phone: '+1-555-0819',
        vehicleType: 'E_BIKE',
        currentLocation: { latitude: 37.7749, longitude: -122.4194 }
      }
    });
    assert.equal(outRes.status, 200);
    assert.equal(outRes.json.data.previousStatus, 'PREPARING');
    assert.equal(outRes.json.data.currentStatus, 'OUT_FOR_DELIVERY');

    const deliveredRes = await api('PATCH', '/api/orders/ord_pizza_101/status', {
      status: 'DELIVERED',
      note: 'Left at front door'
    });
    assert.equal(deliveredRes.status, 200);
    assert.equal(deliveredRes.json.data.currentStatus, 'DELIVERED');
    assert.equal(deliveredRes.json.data.eta.estimatedMinutesRemaining, 0);
  });

  it('PATCH /api/orders/:orderId/eta updates remaining minutes and traffic delay', async () => {
    const etaRes = await api('PATCH', '/api/orders/ord_pizza_101/eta', {
      estimatedMinutesRemaining: 15,
      trafficDelayMinutes: 5,
      delayReason: 'Bridge traffic congestion',
      courierLocation: { latitude: 37.7765, longitude: -122.418 }
    });
    assert.equal(etaRes.status, 200);
    assert.equal(etaRes.json.data.eta.estimatedMinutesRemaining, 20);
    assert.equal(etaRes.json.data.eta.trafficDelayMinutes, 5);
    assert.equal(etaRes.json.data.eta.delayReason, 'Bridge traffic congestion');
  });

  it('blocks negative delivery ETA payloads with 400 validation error', async () => {
    const badEta = await api('PATCH', '/api/orders/ord_pizza_101/eta', {
      estimatedMinutesRemaining: -15,
      trafficDelayMinutes: 0
    });
    assert.equal(badEta.status, 400);
    assert.equal(badEta.json.success, false);
    assert.match(badEta.json.message, /Validation failed/);
  });

  it('blocks transitions on terminal DELIVERED orders with 409 Conflict', async () => {
    const conflictRes = await api('PATCH', '/api/orders/ord_sushi_202/status', {
      status: 'PREPARING',
      note: 'Invalid backward transition'
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json.success, false);
    assert.match(conflictRes.json.message, /terminal 'DELIVERED'/);
  });

  it('returns 404 Not Found for unknown order IDs', async () => {
    const notFound = await api('GET', '/api/orders/ord_unknown_999');
    assert.equal(notFound.status, 404);
    assert.equal(notFound.json.success, false);
  });
});
