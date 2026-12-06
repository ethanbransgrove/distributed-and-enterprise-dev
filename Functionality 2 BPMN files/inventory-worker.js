'use strict';

// Functionality 2: Inventory and Seasonal Availability.
// Uses Node.js built-in modules; no npm packages are required.
// Catalogue updates and notifications are local simulations.
// Only ONE worker process may write to the local JSON inventory store.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Configuration
const INVENTORY_FILE = path.resolve(
  process.env.INVENTORY_STORE || path.join(__dirname, 'inventory-data.json')
);

const WORKER_NAME = 'inventory-saas-worker';
const JOB_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const MESSAGE_TTL_MS = 300_000;

// Validation and availability helpers
const sleep = ms => new Promise((resolve) => setTimeout(resolve, ms));

function today() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function dateOK(date) {
  return (
    typeof date === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    !Number.isNaN(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date
  );
}

function stockOK(quantity) {
  return Number.isSafeInteger(quantity) && quantity >= 0;
}

function avail(stock, start, end, day = today()) {
  return stock > 0 && start <= day && day <= end
    ? 'AVAILABLE'
    : 'UNAVAILABLE';
}

// Local inventory storage
function blank() {
  return { products: {}, requests: {}, audit: [], notifications: {} };
}

function read() {
  return fs.existsSync(INVENTORY_FILE) 
  ? JSON.parse(fs.readFileSync(INVENTORY_FILE,'utf8')) 
  : blank(); 
}

function write(store) {
  const temporaryFile = `${INVENTORY_FILE}.${randomUUID()}.tmp`; 
  fs.writeFileSync(temporaryFile, JSON.stringify(store,null,2), {
    mode:0o600
  }); 
  fs.renameSync(temporaryFile,INVENTORY_FILE); 
}

function transaction(updateStore) {
  // Synchronous read/check/write within this process only.
  // This is not a database transaction or a lock between multiple workers.
  const store = read();
  const output = updateStore(store);
  write(store);
  return output;
}

function key(id) {
  // Prefix IDs so they cannot match special object-property names.
  return `id:${id}`;
}

function log(store, variables, event, detail = '') {
  store.audit.push({
    at: new Date().toISOString(),
    requestId: variables.requestId || null,
    productId: variables.productId || null,
    event,
    detail
  });
}

function audit(variables, event, detail = '') {
  transaction((store) => log(store, variables, event, detail));
}

// Business errors are reported to Camunda's BPMN error boundary events.
class BusinessError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function simulationEnabled(variables, flag) {
  return process.env.INVENTORY_TEST_MODE === '1' && variables[flag] === true;
}

// Request preparation
function prepare(variables, job, requestType) {
  const producerUpdate = requestType === 'producer';
  const productId = clean(
    producerUpdate ? variables.textfield_oq64wa : variables.productId
  );

  // These form keys must match the existing Camunda form exactly.
  return {
    requestType,
    producerUpdate,
    productId,
    requestId: producerUpdate
      ? `producer:${job.jobKey}`
      : clean(variables.requestId) || `missing:${job.jobKey}`,
    missingRequestId: !producerUpdate && !clean(variables.requestId),
    requestedStock: producerUpdate ? variables.number_qyo7kp ?? null : null,
    requestedStart: producerUpdate ? variables.datetime_hjmfum ?? null : null,
    requestedEnd: producerUpdate ? variables.datetime_06m6mr ?? null : null,
    orderQuantity: requestType === 'order'
      ? variables.quantity ?? variables.orderQuantity ?? null
      : null,
    rejectionReason: '',
    saved: false,
    alreadyProcessed: false
  };
}

function fingerprint(variables) {
  // The same request ID must always describe the same requested change.
  return JSON.stringify([
    variables.requestType,
    variables.productId,
    variables.requestedStock,
    variables.requestedStart,
    variables.requestedEnd,
    variables.orderQuantity
  ]);
}

function getProduct(store, variables) {
  return store.products[key(variables.productId)] || null;
}

function rejectedResult(variables, reason) {
  return {
    requestStatus: 'REJECTED',
    rejectionReason: reason || variables.rejectionReason || 'Invalid request'
  };
}

// Simulated notification helpers
function notification(variables) {
  return {
    notificationId: `notice:${variables.requestId}`,
    requestId: variables.requestId,
    productId: variables.productId,
    requestType: variables.requestType,
    availabilityStatus: variables.availabilityStatus,
    stock: variables.newStock,
    simulateNotificationFailure: variables.simulateNotificationFailure === true,
    simulatePermanentNotificationFailure:
      variables.simulatePermanentNotificationFailure === true
  };
}

function delivery(variables, initial = false) {
  return transaction((store) => {
    const notificationId = clean(variables.notificationId);
    if (!notificationId) {
      throw Error('Missing notificationId');
    }

    const notice = store.notifications[key(notificationId)];
    if (!notice) {
      throw Error('Notification not in local outbox');
    }

    const nextAttempt = initial ? 1 : Number(variables.attemptsMade || 0) + 1;

    // Reactivating the same attempt must not repeat its side effect.
    if (notice.attemptsMade >= nextAttempt || notice.delivered) {
      return {
        attemptsMade: notice.attemptsMade,
        maxAttempts: 3,
        delivered: notice.delivered
      };
    }

    const delivered = !simulationEnabled(notice, 'simulatePermanentNotificationFailure');
    notice.attemptsMade = nextAttempt;
    notice.delivered = delivered;
    notice.status = delivered ? 'DELIVERED' : 'PENDING';

    log(store, notice, delivered
      ? 'SIMULATED_NOTIFICATION_DELIVERED'
      : 'SIMULATED_NOTIFICATION_FAILED');

    return { attemptsMade: nextAttempt, maxAttempts: 3, delivered };
  });
}

// Job handlers
// Each key is an existing BPMN job type. Returned properties become variables.
// Keep the handler map so the local tests can exercise each job independently.
const handlers = {
  // Convert producer forms, order messages and seasonal messages into requests.
  'prepare-producer-request': (variables, job) => prepare(variables, job, 'producer'),
  'prepare-order-request': (variables, job) => prepare(variables, job, 'order'),
  'prepare-seasonal-recheck': (variables, job) => prepare(variables, job, 'seasonal'),

  'load-product-and-previous-result': (variables) => {
    if (simulationEnabled(variables, 'simulateReadFailure')) {
      throw new BusinessError('READ_FAILED', 'Simulated read failure');
    }

    let store;
    try {
      store = read();
    } catch (error) {
      throw new BusinessError('READ_FAILED', 'Cannot read inventory store');
    }

    const previous = store.requests[key(variables.requestId)];
    const product = getProduct(store, variables);

    return {
      alreadyProcessed: !!previous && previous.fingerprint === fingerprint(variables),
      requestIdConflict: !!previous && previous.fingerprint !== fingerprint(variables),
      loadedProduct: product,
      expectedVersion: product?.version ?? null,
      previousResult: previous?.result ?? null
    };
  },

  'return-previous-result': (variables) => ({
    ...(variables.previousResult || {}),
    alreadyProcessed: true
  }),

  'record-read-failure': (variables) => {
    try {
      audit(variables, 'READ_FAILED');
    } catch (error) {
      console.error('Could not persist read failure:', error.message);
    }
    return {
      requestStatus: 'RETRY_REQUIRED',
      rejectionReason: 'Inventory read failed'
    };
  },

  'check-product-publication': (variables) => ({
    published: variables.loadedProduct?.published === true,
    rejectionReason: variables.loadedProduct?.published === true
      ? ''
      : 'Product not found or not published'
  }),

  // Validate the requested change before allowing the save task to run.
  'stock-and-dates-validation': (variables) => {
    const product = variables.loadedProduct;
    let newStock = variables.requestedStock;
    let seasonStart = variables.requestedStart;
    let seasonEnd = variables.requestedEnd;
    let reason = '';

    if (variables.requestIdConflict) {
      reason = 'Request ID already used for different data';
    } else if (variables.missingRequestId) {
      reason = 'Automated request requires a request ID';
    } else if (!product || !product.published) {
      reason = 'Product not published';
    } else if (variables.requestType === 'order') {
      newStock = product.stock - variables.orderQuantity;
      seasonStart = product.seasonStart;
      seasonEnd = product.seasonEnd;

      if (!stockOK(variables.orderQuantity) || variables.orderQuantity === 0) {
        reason = 'Order quantity must be a positive integer';
      } else if (avail(product.stock, seasonStart, seasonEnd) !== 'AVAILABLE') {
        reason = 'Product unavailable';
      } else if (newStock < 0) {
        reason = 'Insufficient stock';
      }
    } else if (variables.requestType === 'seasonal') {
      newStock = product.stock;
      seasonStart = product.seasonStart;
      seasonEnd = product.seasonEnd;
    }

    if (!reason && (
      !stockOK(newStock) ||
      !dateOK(seasonStart) ||
      !dateOK(seasonEnd) ||
      seasonStart > seasonEnd
    )) {
      reason = 'Stock must be a non-negative integer and season dates must be valid and ordered';
    }

    return {
      validUpdate: !reason,
      rejectionReason: reason,
      newStock: stockOK(newStock) ? newStock : null,
      newSeasonStart: seasonStart ?? null,
      newSeasonEnd: seasonEnd ?? null
    };
  },

  'reject-update-and-return-reason': (variables) => {
    audit(variables, 'REJECTED', variables.rejectionReason);
    return rejectedResult(variables);
  },

  'send-validation-feedback-to-producer': (variables) => ({
    validationFeedback: variables.rejectionReason,
    requestStatus: 'CORRECTION_REQUIRED'
  }),

  'reject-automated-request-and-return-reason': (variables) => rejectedResult(variables),

  'check-stock-and-season': (variables) => ({
    availabilityStatus: avail(
      variables.newStock,
      variables.newSeasonStart,
      variables.newSeasonEnd
    )
  }),

  // Save once per request ID and reject a stale version of the product.
  'save-stock-status-and-audit-entry': (variables) => {
    try {
      return transaction((store) => {
        const previous = store.requests[key(variables.requestId)];
        if (previous) {
          if (previous.fingerprint !== fingerprint(variables)) {
            throw new BusinessError('UPDATE_CONFLICT', 'Request ID reused');
          }
          return previous.result;
        }

        const product = getProduct(store, variables);
        if (
          simulationEnabled(variables, 'simulateConflict') ||
          !product ||
          !product.published ||
          product.version !== variables.expectedVersion
        ) {
          throw new BusinessError('UPDATE_CONFLICT', 'Product changed; refresh and retry');
        }

        if (
          variables.validUpdate !== true ||
          !stockOK(variables.newStock) ||
          !dateOK(variables.newSeasonStart) ||
          !dateOK(variables.newSeasonEnd) ||
          variables.newSeasonStart > variables.newSeasonEnd
        ) {
          throw new BusinessError('UPDATE_CONFLICT', 'Invalid save data');
        }

        const status = avail(
          variables.newStock,
          variables.newSeasonStart,
          variables.newSeasonEnd
        );

        if (
          variables.requestType === 'order' &&
          avail(product.stock, product.seasonStart, product.seasonEnd) !== 'AVAILABLE'
        ) {
          throw new BusinessError('UPDATE_CONFLICT', 'Product no longer available');
        }

        Object.assign(product, {
          stock: variables.newStock,
          seasonStart: variables.newSeasonStart,
          seasonEnd: variables.newSeasonEnd,
          availabilityStatus: status,
          version: product.version + 1
        });

        const outputVariables = {
          saved: true,
          requestStatus: 'ACCEPTED',
          newStock: product.stock,
          availabilityStatus: status,
          savedVersion: product.version
        };

        store.requests[key(variables.requestId)] = {
          fingerprint: fingerprint(variables),
          result: outputVariables
        };
        log(store, variables, 'SAVED', `version ${product.version}`);
        return outputVariables;
      });
    } catch (error) {
      if (error instanceof BusinessError) {
        throw error;
      }
      throw new BusinessError('SAVE_FAILED', 'Inventory save failed');
    }
  },

  'report-update-conflict': (variables) => {
    try {
      audit(variables, 'UPDATE_NOT_CONFIRMED');
    } catch (error) {
      console.error(error.message);
    }
    return {
      requestStatus: 'NOT_CONFIRMED',
      rejectionReason: 'Conflict or inventory save failure; refresh and retry'
    };
  },

  'update-catalogue-availability': (variables) => transaction((store) => {
    const product = getProduct(store, variables);
    if (!product) {
      throw Error('Product missing');
    }
    product.catalogueAvailability = product.availabilityStatus;
    return {
      catalogueUpdated: true,
      catalogueAvailability: product.catalogueAvailability
    };
  }),

  // Notification delivery is recorded locally, not sent by email or SMS.
  'send-order-result': (variables) => {
    if (
      simulationEnabled(variables, 'simulateNotificationFailure') ||
      simulationEnabled(variables, 'simulatePermanentNotificationFailure')
    ) {
      throw new BusinessError('NOTIFICATION_FAILED', 'Simulated notification failure');
    }

    const notice = notification(variables);
    transaction((store) => {
      if (!store.notifications[key(notice.notificationId)]) {
        store.notifications[key(notice.notificationId)] = {
          ...notice,
          attemptsMade: 1,
          delivered: true,
          status: 'DELIVERED'
        };
        log(store, variables, 'SIMULATED_NOTIFICATION_DELIVERED');
      }
    });
    return { notificationDelivered: true, notificationId: notice.notificationId };
  },

  'queue-notification-for-retry': async (variables, job, publishMessage) => {
    const notice = notification(variables);
    transaction((store) => {
      if (!store.notifications[key(notice.notificationId)]) {
        store.notifications[key(notice.notificationId)] = {
          ...notice,
          attemptsMade: 0,
          delivered: false,
          status: 'PENDING'
        };
        log(store, variables, 'NOTIFICATION_QUEUED');
      }
    });

    await publishMessage(
      'NotificationQueued', notice.notificationId, notice.notificationId, notice
    );
    return { notificationQueued: true, notificationId: notice.notificationId };
  },

  // The scheduler publishes a separate message for each changed product.
  'find-products-due-for-season-recheck': () => {
    const day = today();
    return {
      dueProducts: Object.values(read().products)
        .filter((product) => product.published && product.availabilityStatus !==
          avail(product.stock, product.seasonStart, product.seasonEnd, day))
        .map((product) => ({
          productId: product.productId,
          requestId: `season:${product.productId}:${day}:${product.version}`
        }))
    };
  },

  'publish-seasonal-recheck-messages': async (variables, job, publishMessage) => {
    for (const product of variables.dueProducts || []) {
      await publishMessage(
        'InventorySeasonCheckRequested', product.productId, product.requestId, product
      );
    }
    return { seasonalMessagesPublished: (variables.dueProducts || []).length };
  },

  'attempt-notification-delivery': (variables) => delivery(variables, true),
  'retry-notification-delivery': (variables) => delivery(variables),

  'record-notification-failure': (variables) => transaction((store) => {
    const notice = store.notifications[key(variables.notificationId)];
    if (!notice) {
      throw Error('Missing notification');
    }
    if (!notice.delivered) {
      notice.status = 'MANUAL_FOLLOW_UP';
      log(store, notice, 'MANUAL_FOLLOW_UP');
    }
    return { manualFollowUp: !notice.delivered };
  })
};

// OAuth token management
let cachedToken;
let tokenExpiresAt = 0;
let tokenRequest;

async function getAccessToken() {
  if (cachedToken && Date.now() < tokenExpiresAt - 30_000) {
    return cachedToken;
  }
  if (tokenRequest) {
    return tokenRequest;
  }

  // All polling loops share one token request while a refresh is in progress.
  tokenRequest = (async () => {
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.CAMUNDA_CLIENT_ID,
      client_secret: process.env.CAMUNDA_CLIENT_SECRET,
      audience: process.env.CAMUNDA_TOKEN_AUDIENCE || 'zeebe.camunda.io'
    });

    const response = await fetch(
      process.env.CAMUNDA_OAUTH_URL || 'https://login.cloud.camunda.io/oauth/token',
      { method: 'POST', body, signal: AbortSignal.timeout(15_000) }
    );
    if (!response.ok) {
      throw Error(`OAuth HTTP ${response.status}`);
    }

    const data = await response.json();
    cachedToken = data.access_token;
    tokenExpiresAt = Date.now() + 1000 * (data.expires_in || 300);
    return cachedToken;
  })();

  try {
    return await tokenRequest;
  } finally {
    tokenRequest = null;
  }
}

// HTTP helpers
function apiBase() {
  return process.env.CAMUNDA_REST_ADDRESS
    .replace(/\/+$/, '')
    .replace(/\/v2$/, '') + '/v2';
}

async function post(endpoint, body, retryOn401 = true) {
  const response = await fetch(apiBase() + endpoint, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${await getAccessToken()}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  if (response.status === 401 && retryOn401) {
    cachedToken = null;
    return post(endpoint, body, false);
  }

  const responseText = await response.text();
  if (!response.ok) {
    const error = Error(`${endpoint}: HTTP ${response.status} ${responseText.slice(0, 500)}`);
    error.status = response.status;
    throw error;
  }
  return responseText ? JSON.parse(responseText) : {};
}

// Message publishing
async function publish(name, correlationKey, messageId, variables) {
  try {
    await post('/messages/publication', {
      name,
      correlationKey,
      messageId,
      timeToLive: MESSAGE_TTL_MS,
      variables
    });
  } catch (error) {
    if (error.status !== 409) {
      throw error;
    }
    console.log('Message already buffered:', messageId);
  }
}

// Job activation, execution and completion
async function poll(jobType) {
  while (true) {
    try {
      const data = await post('/jobs/activation', {
        type: jobType,
        worker: WORKER_NAME,
        timeout: JOB_TIMEOUT_MS,
        maxJobsToActivate: 1,
        requestTimeout: 1000
      });

      for (const job of data.jobs || []) {
        const jobEndpoint = `/jobs/${encodeURIComponent(job.jobKey)}`;
        let outputVariables;

        try {
          outputVariables = await handlers[jobType](job.variables || {}, job, publish);
        } catch (error) {
          console.error(jobType, error.message);
          try {
            if (error instanceof BusinessError) {
              await post(jobEndpoint + '/error', {
                errorCode: error.code,
                errorMessage: error.message
              });
            } else {
              await post(jobEndpoint + '/failure', {
                retries: Math.max(0, (job.retries ?? 1) - 1),
                errorMessage: error.message,
                retryBackOff: 2000
              });
            }
          } catch (reportError) {
            console.error('Cannot report job failure:', reportError.message);
          }
          continue;
        }

        // A lost completion response does not mean the business action failed.
        // Keep completion errors separate so a retry can use the saved result.
        try {
          await post(jobEndpoint + '/completion', { variables: outputVariables });
          console.log(`Completed ${jobType} (${job.jobKey})`);
        } catch (error) {
          console.error('Completion not confirmed; job may be retried:', jobType, error.message);
        }
      }

      if (!data.jobs?.length) {
        await sleep(250);
      }
    } catch (error) {
      console.error('Polling', jobType, error.message);
      await sleep(3000);
    }
  }
}

// Local demonstration data
function seed(id, stock, start, end) {
  if (!clean(id) || !stockOK(stock) || !dateOK(start) || !dateOK(end) || start > end) {
    throw Error('Invalid seed arguments');
  }

  return transaction((store) => {
    if (store.products[key(id)]) {
      throw Error('Product already exists; no overwrite');
    }
    const status = avail(stock, start, end);
    store.products[key(id)] = {
      productId: id,
      published: true,
      stock,
      seasonStart: start,
      seasonEnd: end,
      availabilityStatus: status,
      catalogueAvailability: status,
      version: 1
    };
    return store.products[key(id)];
  });
}

// Command-line entry point
async function main() {
  const [command, ...args] = process.argv.slice(2);

  if (command === 'seed') {
    console.log(seed(
      args[0], args[1] === undefined ? NaN : Number(args[1]), args[2], args[3]
    ));
    return;
  }
  if (command === 'inspect') {
    console.log(JSON.stringify(read(), null, 2));
    return;
  }
  if (command === 'types') {
    console.log(Object.keys(handlers).join('\n'));
    return;
  }

  if (command === 'order' || command === 'seasonal') {
    const [productId, requestId, quantity] = args;
    if (!clean(productId) || !clean(requestId)) {
      throw Error('Provide product ID and unique request ID');
    }

    const variables = { productId, requestId };
    if (command === 'order') {
      variables.quantity = Number(quantity);
      if (!stockOK(variables.quantity) || variables.quantity === 0) {
        throw Error('Positive integer quantity required');
      }
    }

    await publish(
      command === 'order' ? 'InventoryStockDecreaseRequested' : 'InventorySeasonCheckRequested',
      productId,
      requestId,
      variables
    );
    console.log('Message published or already buffered:', requestId);
    return;
  }

  for (const name of ['CAMUNDA_CLIENT_ID', 'CAMUNDA_CLIENT_SECRET', 'CAMUNDA_REST_ADDRESS']) {
    if (!process.env[name]) {
      throw Error(`Set ${name}`);
    }
  }

  await getAccessToken();
  console.log(`OAuth connected; polling ${Object.keys(handlers).length} job types at ${apiBase()}`);
  await Promise.all(Object.keys(handlers).map(poll));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

// Public exports retained for the existing automated tests.
module.exports = { handlers, seed, read, avail, dateOK, BusinessError };