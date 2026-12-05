const CAMUNDA_CLIENT_ID = process.env.CAMUNDA_CLIENT_ID;
const CAMUNDA_CLIENT_SECRET = process.env.CAMUNDA_CLIENT_SECRET;
const CAMUNDA_OAUTH_URL =
  process.env.CAMUNDA_OAUTH_URL ||
  'https://login.cloud.camunda.io/oauth/token';
const CAMUNDA_REST_ADDRESS = (
  process.env.CAMUNDA_REST_ADDRESS ||
  'http://localhost:8080'
).replace(/\/$/, '');

if (!CAMUNDA_CLIENT_ID || !CAMUNDA_CLIENT_SECRET) {
  console.error(
    'FATAL: Set CAMUNDA_CLIENT_ID and CAMUNDA_CLIENT_SECRET environment variables.'
  );
  process.exit(1);
}

const API_BASE = `${CAMUNDA_REST_ADDRESS}/v2`;
const WORKER_NAME = 'marketplace-saas-worker-debug';
const POLL_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 1_000;
const MAX_JOBS = 5;
const MESSAGE_CORRELATION_ATTEMPTS = 25;
const MESSAGE_CORRELATION_INTERVAL_MS = 500;

//OAuth token management
let cachedToken = null;
let tokenExpiresAt = 0;

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function getAccessToken() {
  // Refresh if token is missing or will expire within 30 seconds
  if (cachedToken && Date.now() < tokenExpiresAt - 30_000) {
    return cachedToken;
  }

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: CAMUNDA_CLIENT_ID,
    client_secret: CAMUNDA_CLIENT_SECRET,
    audience: 'zeebe.camunda.io',
  });

  const response = await fetch(CAMUNDA_OAUTH_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `OAuth token request failed (${response.status}): ${text}`
    );
  }

  const data = await response.json();
  cachedToken = data.access_token;
  // expires_in is in seconds
  tokenExpiresAt = Date.now() + (data.expires_in || 300) * 1000;
  console.log('  [auth] Obtained new OAuth access token.');
  return cachedToken;
}

async function authHeaders() {
  const token = await getAccessToken();
  return {
    'content-type': 'application/json',
    accept: 'application/json',
    authorization: `Bearer ${token}`,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

//HTTP helpers
async function post(path, body, retryOn401 = true) {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: await authHeaders(),
    body: JSON.stringify(body ?? {}),
  });

  if (response.status === 401 && retryOn401) {
    cachedToken = null;
    tokenExpiresAt = 0;
    return post(path, body, false);
  }

  const responseText = await response.text();
  let responseBody = null;
  if (responseText) {
    try {
      responseBody = JSON.parse(responseText);
    } catch {
      responseBody = responseText;
    }
  }

  if (!response.ok) {
    const detail =
      typeof responseBody === 'string'
        ? responseBody
        : JSON.stringify(responseBody);
    throw new ApiError(
      `${response.status} ${response.statusText} for ${path}: ${detail}`, response.status
    );
  }
  return responseBody;
}

//Message publishing
async function publishBpmnMessage(name, variables, extraVariables = {}) {
  const listingId = variables?.listingId;
  if (
    listingId === undefined ||
    listingId === null ||
    String(listingId).trim() === ''
  ) {
    throw new Error(
      `Cannot send '${name}': job has no listingId variable.`
    );
  }

  await post('/messages/publication', {
    name,
    correlationKey: String(listingId),
    timeToLive: 300000,
    variables: { ...variables, ...extraVariables },
  });
  console.log(
    `  Message published/buffered: ${name} (listingId=${listingId})`
  );
}


async function correlateBpmnMessage(
  name,
  variables,
  extraVariables = {}
) {
  const listingId = variables?.listingId;

  if (
    listingId === undefined ||
    listingId === null ||
    String(listingId).trim() === ''
  ) {
    throw new Error(
      `Cannot correlate '${name}': listingId is missing.`
    );
  }

  const correlationKey = String(listingId);

  const message = {
    name,
    correlationKey,
    variables: {
      ...variables,
      ...extraVariables,
    },
  };

  let lastError;

  for (
    let attempt = 1;
    attempt <= MESSAGE_CORRELATION_ATTEMPTS;
    attempt++
  ) {
    try {
      const result = await post(
        '/messages/correlation',
        message
      );

      console.log(
        `[message] CORRELATED '${name}' ` +
        `for listingId=${correlationKey}. ` +
        `Process instance: ${result?.processInstanceKey || 'confirmed'}`
      );

      return result;

    } catch (error) {
      lastError = error;

      const retryable =
        error instanceof ApiError &&
        [404, 500, 503].includes(error.status);

      if (
        !retryable ||
        attempt === MESSAGE_CORRELATION_ATTEMPTS
      ) {
        break;
      }

      console.log(
        `[message] Waiting for '${name}' subscription. ` +
        `Attempt ${attempt}/${MESSAGE_CORRELATION_ATTEMPTS}`
      );

      await sleep(MESSAGE_CORRELATION_INTERVAL_MS);
    }
  }

  throw new Error(
    `Message '${name}' could not be correlated for listingId ` +
    `${correlationKey}. Last error: ${lastError?.message}`
  );
}

// Validation

function hasRequiredValue(value) {
  if (value === undefined || value === null) return false;

  if (Array.isArray(value)) {
    return value.some(
      item =>
        item !== undefined &&
        item !== null &&
        String(item).trim() !== ''
    );
  }

  if (typeof value === 'string') {
    return value.trim() !== '';
  }

  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'object') {
    return Object.keys(value).length > 0;
  }

  return true;
}

// Bristol postcode districts
const BRISTOL_POSTCODE_DISTRICTS = new Set([
  '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11',
  '13', '14', '15', '16',
  '20', '21', '22', '23', '24', '25', '26', '27', '28', '29',
  '30', '31', '32', '34', '35', '36', '37',
  '39', '40', '41', '48', '49'
]);

function isValidBristolPostcode(value) {
  if (typeof value !== 'string') return false;

  const postcode = value.toUpperCase().replace(/\s+/g, '');

  const match = postcode.match(/^BS(\d{1,2})(\d[A-Z]{2})$/);

  if (!match) return false;

  return BRISTOL_POSTCODE_DISTRICTS.has(match[1]);
}

function validateListing(v) {

  const errors = [];

  // Required fields
  const required = [
    ['productName', 'Product name'],
    ['description', 'Description'],
    ['category', 'Category'],
    ['availabilityStart', 'Availability start'],
    ['availabilityEnd', 'Availability end'],
    ['farmOrigin', 'Farm origin'],
    ['farmPostcode', 'Farm postcode'],
    ['bestBeforeDate', 'Best-before date'],
    ['allergens', 'Allergens']
  ];

  for (const [key, label] of required) {
    if (!hasRequiredValue(v[key])) {
      errors.push(
        key === 'allergens'
          ? 'You must select at least one allergens option.'
          : `${label} is required.`
      );
    }
  }

  // Price validation
  const price = Number(v.price);

  if (!Number.isFinite(price) || price <= 0) {
    errors.push('Price must be greater than £0.');
  }

  // Quantity validation
  const quantity = Number(v.quantity);

  if (!Number.isFinite(quantity) || quantity <= 0) {
    errors.push('Available quantity must be greater than 0.');
  }

  // Date validation
  const start = Date.parse(v.availabilityStart);
  const end = Date.parse(v.availabilityEnd);
  const bestBefore = Date.parse(v.bestBeforeDate);

  if (v.availabilityStart && !Number.isFinite(start)) {
    errors.push('Availability start must be a valid date.');
  }

  if (v.availabilityEnd && !Number.isFinite(end)) {
    errors.push('Availability end must be a valid date.');
  }

  if (v.bestBeforeDate && !Number.isFinite(bestBefore)) {
    errors.push('Best-before date must be a valid date.');
  }

  // Availability end must not be before availability start
  if (
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    end < start
  ) {
    errors.push(
      'Availability end must be on or after availability start.'
    );
  }

  // Best-before date must be strictly AFTER availability end
  if (
    Number.isFinite(end) &&
    Number.isFinite(bestBefore) &&
    bestBefore <= end
  ) {
    errors.push(
      'Best-before date has to be after availability end date.'
    );
  }

  // Bristol postcode validation
  if (
    hasRequiredValue(v.farmPostcode) &&
    !isValidBristolPostcode(String(v.farmPostcode).trim())
  ) {
    errors.push(
      'Farm postcode must be a valid full postcode in the Bristol (BS) postcode area.'
    );
  }

  // IMPORTANT: Return the validation result
  return {
    isValid: errors.length === 0,
    validationErrors: errors.join('\n')
  };
}

//Job handlers
async function runMockHandler(type, job) {
  const v = job.variables || {};
  let outputVariables = {};

  switch (type) {
    case 'publish-product-listing':
      await publishBpmnMessage('Product listing submitted', v, {
        verificationAttempts: 0,
      });
      break;

    case 'validate-product-data': {
      outputVariables = validateListing(v);
      // Ensure the validation function returned a valid result
      if (
        !outputVariables ||
        typeof outputVariables.isValid !== 'boolean'
      ) {
        throw new Error(
          'Product validation did not return a valid result.'
        );
      }

      console.log(
        `  Listing validation: ${
          outputVariables.isValid ? 'valid' : 'invalid'
        }`
      );

      if (outputVariables.validationErrors) {
        console.log(
          `  ${outputVariables.validationErrors.replace(/\n/g, ' | ')}`
        );
      }

      break;
    }
    case 'send-validation-errors':
      await correlateBpmnMessage(
        'Correction request',
        v,
        {
          isValid: false,
          validationErrors:
            v.validationErrors ||
            'Please correct the submitted product data.'
        }
      );
      break;

    case 'verify-organic-certificate': {
      const certificateId = String(v.certificateId || '').trim();
      outputVariables = {
        certificateValid:
          certificateId.length > 0 &&
          !certificateId.toUpperCase().startsWith('INVALID'),
      };
      console.log(
        `  Mock certificate result: ${
          outputVariables.certificateValid ? 'valid' : 'invalid'
        }`
      );
      break;
    }

    case 'notify-producer-certificate-invalid': {
      const certificateId = String(
        v.certificateId || ''
      ).trim();

      await correlateBpmnMessage(
        'Certificate problem',
        v,
        {
          certificateId,
          verificationMessage:
            `The certificate ID '${certificateId || '(empty)'}' could not be verified. ` +
            'Enter a valid certificate ID or withdraw the organic claim.'
        }
      );

      break;
    }

    case 'publish-corrected-product-listing':
      await correlateBpmnMessage(
        'Corrected product listing',
        v
      );
      break;

    case 'publish-certificate-decision': {
      const certAction = String(
        v.certAction || ''
      ).trim().toUpperCase();

      if (!['RECHECK', 'WITHDRAW'].includes(certAction)) {
        throw new Error(
          `certAction must be RECHECK or WITHDRAW; received '${v.certAction}'.`
        );
      }

      await correlateBpmnMessage(
        'Producer certificate decision',
        v,
        {
          certificateId: v.certificateId,
          certAction
        }
      );

      break;
    }

    case 'publish-product': {
      const listingId = String(v.listingId || '').trim();

      if (!listingId) {
        throw new Error(
          'Cannot publish product: listingId is missing.'
        );
      }

      // Get the product information from the current Camunda process variables.
      const organicClaim =
        v.organicClaim === true ||
        ['true', 'yes', '1'].includes(
          String(v.organicClaim).toLowerCase()
        );

      const certificateValid =
        v.certificateValid === true;

      // Simulate successful publication in the catalogue.
      outputVariables = {
        cataloguePublished: true,
        listingStatus: 'PUBLISHED',
        publicationStatus: 'PUBLISHED',
        catalogueReference: `CAT-${listingId}`,
        organicBadge: organicClaim && certificateValid,
        publishedAt: new Date().toISOString()
      };

      console.log(
        `[catalogue] Product published successfully: ${listingId}`
      );

      break;
    }
    case 'notify-producer-published':
      await correlateBpmnMessage(
        'Listing published notice',
        v,
        {
          cataloguePublished: true,
          publicationStatus: 'PUBLISHED',
          publishedAt: new Date().toISOString()
        }
      );
      break;

    case 'save-listing-as-draft':
      outputVariables = { savedAsDraft: true };
      console.log('  Mock draft save completed.');
      break;

    default:
      throw new Error(
        `No mock handler is configured for job type '${type}'.`
      );
  }

  const completion =
    Object.keys(outputVariables).length > 0
      ? { variables: outputVariables }
      : {};
  await post(
    `/jobs/${encodeURIComponent(job.jobKey)}/completion`,
    completion
  );
  console.log(`  Completed job ${job.jobKey} (${type})`);
}

//Polling
async function pollJobType(type) {
  while (true) {
    try {
      const result = await post('/jobs/activation', {
        type,
        worker: WORKER_NAME,
        timeout: POLL_TIMEOUT_MS,
        maxJobsToActivate: MAX_JOBS,
        requestTimeout: REQUEST_TIMEOUT_MS,
      });

      for (const job of result?.jobs || []) {
        console.log(`Received job: ${type} (${job.jobKey})`);
        try {
          await runMockHandler(type, job);
        } catch (error) {
          console.error(
            `Job ${job.jobKey} (${type}) was not completed:`,
            error.message
          );
        }
      }
    } catch (error) {
      console.error(
        `Worker poll failed for '${type}': ${error.message}`
      );
      await sleep(1500);
    }
  }
}

const JOB_TYPES = [
  'publish-product-listing',
  'validate-product-data',
  'send-validation-errors',
  'verify-organic-certificate',
  'notify-producer-certificate-invalid',
  'publish-product',
  'notify-producer-published',
  'save-listing-as-draft',
  'publish-corrected-product-listing',
  'publish-certificate-decision',
];

async function main() {
  console.log(`Marketplace SaaS worker connecting to ${API_BASE}`);
  console.log('Starting workers for the job types used in your BPMN.');
  console.log('This simulates the certificate and catalogue services; it is for local testing only.');

  // Pre-fetch the token once so all polling loops share the same cached token
  console.log('  [auth] Pre-fetching initial OAuth access token...');
  await getAccessToken();

  await Promise.all(JOB_TYPES.map((type) => pollJobType(type)));
}

main().catch((error) => {
  console.error('Worker stopped:', error);
  process.exitCode = 1;
});