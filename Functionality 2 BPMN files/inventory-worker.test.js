'use strict';

// Local business-logic tests. These do not connect to a Camunda cluster.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');

// Use a temporary store so tests cannot change the deployment's inventory.
// Set these variables before loading the worker, which reads its store path once.
const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'inventory-test-'));
process.env.INVENTORY_STORE = path.join(testDirectory, 'store.json');
process.env.INVENTORY_TEST_MODE = '1';

const {
  handlers,
  seed,
  read,
  avail,
  dateOK,
  BusinessError
} = require('./inventory-worker');

after(() => {
  fs.rmSync(testDirectory, { recursive: true, force: true });
});

// Test helpers
// These scenarios intentionally run in order against one temporary store,
// matching the original test suite's sequence of inventory changes.
const defaultJob = { jobKey: '1' };
const seasonDates = {
  datetime_hjmfum: '2020-01-01',
  datetime_06m6mr: '2099-12-31'
};

function producer(productId = 'P001', stock = 50, job = defaultJob, extra = {}) {
  return {
    ...extra,
    ...handlers['prepare-producer-request']({
      textfield_oq64wa: productId,
      number_qyo7kp: stock,
      ...seasonDates
    }, job)
  };
}

function step(variables, jobType) {
  return { ...variables, ...handlers[jobType](variables) };
}

function loaded(variables) {
  const loadedVariables = step(variables, 'load-product-and-previous-result');
  return step(loadedVariables, 'check-product-publication');
}

function validated(variables) {
  return step(loaded(variables), 'stock-and-dates-validation');
}

function save(variables) {
  const availabilityVariables = step(variables, 'check-stock-and-season');
  return step(availabilityVariables, 'save-stock-status-and-audit-entry');
}

// Handler coverage and basic validation
// Test names are retained so they still match testing-evidence.md.
test('22 handlers', () => {
  assert.equal(Object.keys(handlers).length, 22);
});

test('date validity', () => {
  assert.equal(dateOK('2026-02-30'), false);
  assert.equal(dateOK('2024-02-29'), true);
});

test('season inclusive and zero stock', () => {
  assert.equal(avail(2, '2026-11-01', '2026-11-30', '2026-11-30'), 'AVAILABLE');
  assert.equal(avail(0, '2026-11-01', '2026-11-30', '2026-11-30'), 'UNAVAILABLE');
});

// Producer updates, publication and repeated requests
test('seed and publication', () => {
  seed('P001', 20, '2020-01-01', '2099-12-31');
  assert.equal(loaded(producer()).published, true);
  assert.equal(loaded(producer('missing')).published, false);
});

test('producer update persists', () => {
  const result = save(validated(producer()));
  assert.equal(result.saved, true);
  assert.equal(read().products['id:P001'].stock, 50);
});

test('duplicate request returns prior result', () => {
  const variables = loaded(producer());
  assert.equal(variables.alreadyProcessed, true);
  assert.equal(handlers['return-previous-result'](variables).newStock, 50);
});

test('same ID different payload rejected', () => {
  assert.equal(validated(producer('P001', 40)).validUpdate, false);
});

test('invalid stock rejected', () => {
  const variables = producer('P001', -1, { jobKey: '2' });
  assert.equal(validated(variables).validUpdate, false);
});

// Orders and conflicting inventory updates
test('order decrease', () => {
  const variables = handlers['prepare-order-request']({
    productId: 'P001',
    requestId: 'order1',
    quantity: 3
  }, defaultJob);

  assert.equal(save(validated(variables)).newStock, 47);
});

test('insufficient stock rejected', () => {
  const variables = handlers['prepare-order-request']({
    productId: 'P001',
    requestId: 'order2',
    quantity: 100
  }, defaultJob);

  assert.equal(validated(variables).validUpdate, false);
});

test('conflicting stale update throws BPMN error', () => {
  const staleUpdate = validated(producer('P001', 12, { jobKey: '3' }));
  save(validated(producer('P001', 10, { jobKey: '4' })));

  // The newer save changed the product version, so this old update must fail.
  assert.throws(() => save(staleUpdate), BusinessError);
});

test('read failure throws BPMN error', () => {
  const variables = producer(
    'P001', 5, { jobKey: '5' }, { simulateReadFailure: true }
  );
  assert.throws(() => loaded(variables), BusinessError);
});

// Catalogue and seasonal checks
test('catalogue reflects current stock status', () => {
  const result = handlers['update-catalogue-availability']({ productId: 'P001' });
  assert.equal(result.catalogueAvailability, 'AVAILABLE');
});

test('seasonal scan selects changed availability', () => {
  seed('P002', 1, '2020-01-01', '2020-01-02');

  // Deliberately leave a stale status for a product whose season has ended.
  const store = read();
  store.products['id:P002'].availabilityStatus = 'AVAILABLE';
  fs.writeFileSync(process.env.INVENTORY_STORE, JSON.stringify(store));

  const result = handlers['find-products-due-for-season-recheck']();
  assert.ok(result.dueProducts.some((product) => product.productId === 'P002'));
});

// Simulated notification failures and recovery
test('notification queue and recovery', async () => {
  const variables = {
    requestId: 'n1',
    productId: 'P001',
    simulateNotificationFailure: true
  };
  assert.throws(() => handlers['send-order-result'](variables), BusinessError);

  // Capture the message locally instead of publishing it to Camunda.
  let queuedMessage;
  await handlers['queue-notification-for-retry'](
    variables,
    defaultJob,
    async (name, correlationKey, messageId, messageVariables) => {
      queuedMessage = messageVariables;
    }
  );

  assert.equal(handlers['attempt-notification-delivery'](queuedMessage).delivered, true);
});

test('notification retries and manual follow-up', async () => {
  let queuedMessage;
  await handlers['queue-notification-for-retry'](
    {
      requestId: 'n2',
      productId: 'P001',
      simulatePermanentNotificationFailure: true
    },
    defaultJob,
    async (name, correlationKey, messageId, messageVariables) => {
      queuedMessage = messageVariables;
    }
  );

  let variables = {
    ...queuedMessage,
    ...handlers['attempt-notification-delivery'](queuedMessage)
  };
  variables = { ...variables, ...handlers['retry-notification-delivery'](variables) };
  variables = { ...variables, ...handlers['retry-notification-delivery'](variables) };

  assert.equal(variables.attemptsMade, 3);
  assert.equal(variables.delivered, false);
  assert.equal(handlers['record-notification-failure'](variables).manualFollowUp, true);
});