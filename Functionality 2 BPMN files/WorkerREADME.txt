FUNCTIONALITY 2 – INVENTORY AND SEASONAL AVAILABILITY
Running the worker in VS Code (Windows PowerShell / Camunda 8 SaaS)
================================================================

This is a newly reconstructed implementation for the latest BPMN export
'Functionality 2_ Inventory and Seasonal Availability (2)(1).bpmn'.
It covers all 22 configured job types, across three executable processes.
It is not a recovered copy of a worker generated in another conversation.

1. SOFTWARE AND FILES
Install Node.js 22 or newer from https://nodejs.org/ and VS Code.
Open the group repository in VS Code, then Terminal > New Terminal.
Choose PowerShell. From the repository root, enter:

    cd "Functionality 2 BPMN files"
    node --version

Place inventory-worker.js, inventory-worker.test.js and this README here.
Keep your existing BPMN and enter-stocks-and-dates-form.form here too.
Use the latest BPMN export, not the older repository version (17 job types).
No npm install or package.json is required: built-in Node modules and fetch.

    node --check .\inventory-worker.js
    node --test .\inventory-worker.test.js
    node .\inventory-worker.js types

Expected: 16 tests pass and 22 job types are listed. These tests do not
contact Camunda; they test the local logic using a disposable data store.

2. CAMUNDA CREDENTIALS
Sign in to Camunda, open Console (Hub on newer versions), select the group's
DEVELOPMENT cluster, and open its API tab. Create an API client named
inventory-worker with the Orchestration Cluster API scope. If you lack
permission, ask the group cluster administrator to create the client.
Copy the Client ID, Client Secret, REST address, OAuth URL and token audience.
Use the REST endpoint, not the Zeebe gRPC endpoint or the Modeler URL.
In the PowerShell terminal where you will run the worker:

    $env:CAMUNDA_CLIENT_ID = 'YOUR_CLIENT_ID'
    $env:CAMUNDA_CLIENT_SECRET = 'YOUR_CLIENT_SECRET'
    $env:CAMUNDA_REST_ADDRESS = 'YOUR_CLUSTER_REST_ADDRESS'
    $env:CAMUNDA_OAUTH_URL = 'https://login.cloud.camunda.io/oauth/token'
    $env:CAMUNDA_TOKEN_AUDIENCE = 'zeebe.camunda.io'

Replace placeholders with actual values, using the OAuth URL and audience
provided by Camunda if different. The worker accepts REST addresses with or
without /v2. These environment variables are scoped to this terminal and its
child processes. For less exposure in command history, enter the secret with:

    $env:CAMUNDA_CLIENT_SECRET = (Read-Host 'Client secret' -AsSecureString | ForEach-Object { [System.Net.NetworkCredential]::new('', $_).Password })

Do not commit credentials, terminal screenshots containing them, or .env files.

3. CREATE A DEMONSTRATION PRODUCT
Functionality 1 currently does not persist products in a shared database.
This worker deliberately does NOT invent a published product when a request
arrives. Seed a test product explicitly before starting the worker:

    node .\inventory-worker.js seed P001 20 2026-01-01 2099-12-31
    node .\inventory-worker.js inspect

P001 is a demo product, not proof of live Functionality 1 integration.
The command will not overwrite existing P001. If it already exists, inspect
its state and use another ID for a fresh demo if needed.
All writes are to inventory-data.json next to the worker, or the absolute
path in INVENTORY_STORE if set. Only one running worker may write this file.
Do not seed, manually edit or delete the store while the worker is running.
Use synthetic data only. This is not a production database.

4. CONFIGURE AND DEPLOY IN CAMUNDA WEB MODELER
Open the latest Functionality 2 diagram in your group's workspace.
Use Implement mode. Check all three pools are executable:
  Marketplace Platform: Process_08pzu33
  Seasonal Scheduler: Process_15f4851
  Notification Retry Service: Process_1s0cp4m
The customer ordering pool is an external participant, not an executable pool.
The latest BPMN already has all 22 job types, no DMN and the following timers:
  Scheduled seasonal check: Cycle R/PT1M
  Wait 1 minute before retry: Duration PT1M
Message names (case-sensitive):
  InventoryStockDecreaseRequested
  InventorySeasonCheckRequested
  NotificationQueued
Keep the three catch-all error boundary events on load, save and send-result.
Keep all conditional sequence flow expressions as in the latest export.
The producer correction route loops back to the SAME Enter stock and dates
user task; a second correction form is not needed for this exported model.

Open the form and check Form ID is Form_1wtnxne. Keep these exact field keys:
  Product ID                 textfield_oq64wa
  New stock quantity         number_qyo7kp
  Season start date          datetime_hjmfum
  Season end date            datetime_06m6mr
In the BPMN, select Enter stock and dates and check its form ID matches.
Do not add output mappings that hide these variables from the worker.
Deploy the form to the development cluster first, then deploy the BPMN to the
same cluster. Camunda 8.9 does not automatically deploy linked forms when
just the BPMN is deployed. For deployment binding, deploy both together as a
process application; current export uses the default latest binding.
If the timer is active, expect a scheduler process instance each minute.

5. START THE WORKER
In the configured PowerShell terminal run:

    node .\inventory-worker.js

Expected startup message: OAuth connected; polling 22 job types at <REST URL>/v2
This confirms authentication, not yet successful process execution. Leave the
terminal running. Completed jobs will print their type and key. Stop with Ctrl+C.
For Functionality 1 use another terminal with its own credentials and run
its marketplace-worker.js there. Do not run duplicate inventory workers.

6. RUN THE FIRST LIVE PRODUCER TEST
In Modeler, select Run for the Marketplace Platform process and choose the
same development cluster; alternatively start the process in Tasklist under
Processes, searching for Process_08pzu33 (name in export: New BPMN diagram).
In Tasklist > Tasks, open Enter stock and dates, assign/claim it if required,
enter P001, 50, 2026-01-01 and 2099-12-31, then Complete/Submit.
Expected (while current date is within dates): AVAILABLE, stock 50, saved true,
requestStatus ACCEPTED. Operate should show a completed Marketplace instance.
The worker also updates a local catalogue field and logs simulated delivery.
If you need to see the persisted result, open another terminal in the same
folder and run node .\inventory-worker.js inspect (read-only).

7. ADDITIONAL LIVE TESTS
Use fresh instances for each producer test. Set stock 0 for UNAVAILABLE;
set an expired season (e.g. 2025-01-01 to 2025-12-31) for UNAVAILABLE;
restore stock 50 and valid dates before the order test. Enter an unknown ID
and correct it when the user task repeats. Enter an end date earlier than the
start date to test the validation loop. validationFeedback is a process
variable; the supplied form does not display it explicitly.

To test message starts, open a second PowerShell terminal, cd to this folder,
and set the same Camunda environment variables there as in step 2. Run:
    node .\inventory-worker.js order P001 ORDER-001 3
    node .\inventory-worker.js order P001 ORDER-001 3
    node .\inventory-worker.js order P001 ORDER-002 999999
    node .\inventory-worker.js seasonal P001 SEASON-001
The first order should deduct 3; the second must not deduct again (the broker
may suppress duplicate messages or the worker may return the previous result).
The excessive quantity must be rejected. Seasonal message recalculates status.
Wait for each instance to finish before issuing the next test. Use new request
IDs when re-running tests with intentionally new requests.

For controlled error demonstrations ONLY, stop the worker and restart with:
    $env:INVENTORY_TEST_MODE = '1'
    node .\inventory-worker.js
Use Modeler Run with initial variables JSON, one of these per fresh instance:
    {"simulateReadFailure":true}
    {"simulateConflict":true}
    {"simulateNotificationFailure":true}
    {"simulatePermanentNotificationFailure":true}
Complete the producer form with valid test data. Expected respectively:
Retry requested; Update not confirmed; Request handled with notification
queued then retry process delivered; three failed retry-process attempts and
manual follow-up. For the last test allow two 1-minute waits. Check Operate.
These are simulated failure scenarios, not evidence of real network delivery.
After testing, stop the worker and disable the test flag before restarting:
    Remove-Item Env:INVENTORY_TEST_MODE -ErrorAction SilentlyContinue

8. TROUBLESHOOTING
401/403: check credentials, OAuth audience, API scope, cluster access and URL.
404: use the orchestration REST address, check /v2, deployed version and job key.
Missing form: verify Form_1wtnxne exists in the same cluster and deploy it.
Waiting at service task: check worker terminal, job type and cluster.
Waiting at timer: normal until timer fires; check it is configured and deployed.
Incident: inspect error in Operate; fix the cause, then retry there if appropriate.
Unknown product: seed or use an existing demo product ID; do not bypass the rule.
If a job reports a BPMN error, the corresponding boundary path should run.
Unexpected technical errors decrement Camunda job retries; no retries creates
an incident. Completion failures are logged; the job can be reactivated later.

9. SOURCE CONTROL AND LIMITATIONS
Commit worker, tests, README, manually exported BPMN and existing form.
Add inventory-data.json, inventory-data.json.*.tmp, .env and .env.* to .gitignore.
If using a custom INVENTORY_STORE path, exclude it too. Never commit secrets.
Acknowledge AI assistance in the code development, describe your review and
local/live testing accurately, and understand each handler for the demonstration.
The assessment brief permits AI-assisted code development with disclosure and
comprehension; it does not permit AI-generated models/diagrams.

No actual Camunda SaaS connection was tested when generating these files.
The local store provides version checking, durable request results and an audit
log in one worker process, not distributed database transactions. Notifications
and the external catalogue are simulated; the ordering system is a message
interface, not an implemented external application. Message publication and
local store writes are not one distributed transaction; recovery from every
possible crash/duplicate has not been verified. A real shared product store,
producer authorization, real notification transport and production monitoring
are required for deployment beyond the prototype. Functionality 1 is unchanged.

References (official Camunda 8.9 docs):
https://docs.camunda.io/docs/8.9/components/console/manage-clusters/manage-api-clients/
https://docs.camunda.io/docs/8.9/components/modeler/web-modeler/run-or-publish-your-process/
https://docs.camunda.io/docs/8.9/components/modeler/web-modeler/modeling/advanced-modeling/form-linking/
https://docs.camunda.io/docs/apis-tools/orchestration-cluster-api-rest/orchestration-cluster-api-rest-overview/
