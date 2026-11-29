# Traceability matrix
This matrix traces each dependency and key strategic rationale element through the strategic BPMN and the opertional BPMNs to its Camunda implementation.

--- 
## Functionality 1 - produc listing, validation and publication
| ID | i\* element (type) · actors | Strategic BPMN | Operational BPMN (Functionality 1) | Camunda implementation |
|---|---|---|---|---|
| T1 | **Validate and publish product listing** (task) · Producer → Marketplace platform | *Manage Product Listings* (call activity); *Product Information* message flow from Producers | Producer pool: *Complete product listing form* → *Submit listing to marketplace*. Form verification pool: *Product listing submitted* start event | User task with `product-listing-form`; job `publish-product-listing` publishes message `Product listing submitted`, correlated on `listingId` |
| T2 | **Complete and accurate product information** (resource) · Marketplace platform → Producer | *Manage Product Listings* | *Validate product data* → *Data valid?* gateway | Job `validate-product-data` checks mandatory fields, price > £0, quantity > 0 and dates; gateway on `isValid` |
| T3 | **Validation errors** (resource) · Producer → Marketplace platform | *Manage Product Listings* | *Data valid?* = No → send errors → *Correction request received* → *Correct product data* | Job `send-validation-errors` (message `Correction request`); variable `validationErrors`; job `publish-corrected-product-listing` |
| T4 | **Verify organic certification** (task) · Marketplace platform → Organic certification verification service | *Certification verification request* message flow to the *Organic certification verification service* pool | *Organic claim made?* → *Verify organic certificate* | Gateway on `organicClaim`; job `verify-organic-certificate` (simulated service) |
| T5 | **Certification details** / **Verification result** (resources) · between Marketplace platform and certification service | *Certification verification request* and *Verification result* message flows | *Verify organic certificate* → *Certificate valid?* | Input `certificateId`, output `certificateValid` |
| T6 | **Reliable verification service** (quality) · Marketplace platform → certification service | Organic certification verification service pool | Error boundary event *Service unavailable* on *Verify organic certificate* → *Count failed attempt* → *Retries left?* → *Wait before retry* (30 s) | Script task increments `verificationAttempts`; gateway `verificationAttempts < 3`; timer `PT30S` |
| T7 | **Decide organic-pending or published without claim** (task) · Marketplace platform → Marketplace administrator | *Marketplace Administrator* lane | *Retries left?* = No → *Decide how to list product (verification unavailable)* | User task with `admin-verification-decision-form`; variables `organicStatus`, `adminNote` (kept for audit) |
| T8 | **Certification decision (correct or withdraw claim)** (resource) · Marketplace platform → Producer | *Manage Product Listings* | *Certificate valid?* = No → *Certificate problem received* → *Correct certificate ID or withdraw organic claim* → *Re-check or withdraw claim?* | Job `notify-producer-certificate-invalid` (message `Certificate problem`); user task with `certificate-correction-form`; gateway on `certAction` (`RECHECK` / `WITHDRAW`); job `publish-certificate-decision` |
| T9 | **Organic badge never shown unverified** (quality) · Customer → Product catalogue service | *Publish Product Catalogue* | *Set organic badge flag* | Script task: `organicBadge = organicClaim = true and certificateValid = true` |
| T10 | **Validated product published** (goal) · Marketplace platform → Product catalogue service | *Publish Product Catalogue* (annotated *Product catalogue service*) | *Publish product* | Job `publish-product` (simulated catalogue); output `cataloguePublished` |
| T11 | **Resolve catalogue publication failure** (task) · Marketplace platform → Marketplace administrator | *Marketplace Administrator* lane | Error boundary event *Publication error* on *Publish product* → *remove catalogue publication failure* | User task with `publication-failure-form` |
| T12 | **Listing published notice** (resource) · Producer → Marketplace platform | *Product Information* message flow with Producers | Notify producer → *Listing published notice received* → *Listing published* end event | Job `notify-producer-published` (message `Listing published notice`) |
| T13 | **Abandoned listing saved as draft** (goal) · Producer → Marketplace platform | *Manage Product Listings* | Timer boundary event *Wait for 2hrs* on *Complete product listing form* → *Save listing as draft* → *Listing saved as draft* | Timer `PT2H`; job `save-listing-as-draft`; output `savedAsDraft` |
| T14 | **Pending listing details** (resource) · Marketplace administrator → Marketplace platform | *Marketplace Administrator* lane; *Marketplace Records* data store | Data shown on the administrator forms | Process variables shown in `admin-verification-decision-form` and `publication-failure-form` |

## Functionality 2 - Inventory and seasonal availability 
| ID | i\* element (type) · actors | Strategic BPMN | Operational BPMN (Functionality 2) | Camunda implementation |
|---|---|---|---|---|
| T15 | **Stock quantity and availability window** (resource) · Inventory service → Producer | *Update Seasonal Inventory and Availability* (call activity) | *Producer starts stock / season update* → *Enter stock and dates* → *Prepare producer request* | User task with `enter-stocks-and-dates-form`; job `prepare-producer-request` |
| T16 | **Product availability kept correct** (goal) · Producer → Inventory service | *Update Seasonal Inventory and Availability* | *Validate stock and dates* → *Valid update?* → *Check stock and season* | Jobs `stock-and-dates-validation`, `check-stock-and-season` |
| T17 | **Update status AVAILABLE/UNAVAILABLE** (task) / **Product publication status** (resource) · Inventory service → Product catalogue service | *Update Seasonal Inventory* → *Publish Product Catalogue* | *Check product is published* → *Published?*; *Update catalogue availability* | Jobs `check-product-publication`, `update-catalogue-availability` |
| T18 | **Products rechecked at season start and end** (goal) / **Seasonal recheck request** (resource) · Inventory service → Seasonal scheduler | *Seasonal recheck* timer start event (annotated *Seasonal scheduler*) → merge gateway | *Scheduled seasonal check* (timer) → *Find products due for season recheck* → *Publish seasonal recheck messages* → *Seasonal recheck received* → *Prepare seasonal recheck* | Timer start; message `InventorySeasonCheckRequested`; job `prepare-seasonal-recheck` |
| T19 | **Stock decremented for order** (goal) / **Stock decrement message** (resource) · Customer ordering process ↔ Inventory service | *Confirm Order Fulfilment* → *Marketplace Records* (stock written) | *Stock decrease requested* message start → *Prepare order request* | Message `InventoryStockDecreaseRequested`; job `prepare-order-request` |
| T20 | **Stock never goes below zero** (quality) · Customer ordering process → Inventory service | *Update Seasonal Inventory and Availability* | *Check stock and season*; *Report update conflict or failure* → *Update not confirmed* | Jobs `check-stock-and-season`, `report-update-conflict` |
| T21 | **Duplicate requests processed once** (quality) · Customer ordering process → Inventory service | *Marketplace Records* data store | *Load product and previous result* → *Already processed?* → *Return previous result* | Jobs `load-product-and-previous-result`, `return-previous-result` |
| T22 | **Traceable stock change** (quality) · Producer → Inventory service | *Marketplace Records* data store | *Save stock, status and audit entry* (with error boundary event) | Job `save-stock-status-and-audit-entry` |
| T23 | **Order result (accepted/rejected)** (resource) · Customer ordering process → Notification service | *Order confirmation* message flow to Customer | *Send order result and notify producer* (with error boundary event) | Job `send-order-result` |
| T24 | **Notify producer of availability change** (task) · Inventory service → Notification service; **Notifications reliably delivered** (quality) · Producer → Notification service | *Producer Orders* / producer message flows | *Queue notification for retry* → *Request handled; notification queued* | Job `queue-notification-for-retry` |
| T25 | **Stock-out, low-stock and out-of-season alerts** (resource) · Producer → Notification service | Producer message flows | *Send validation feedback to producer*; *Reject update and return reason* | Jobs `send-validation-feedback-to-producer`, `reject-update-and-return-reason` |

## Customer facing dependencies 
 
| ID | i\* element (type) · actors | Strategic BPMN | Operational BPMN | Camunda implementation |
|---|---|---|---|---|
| T26 | **Access accurate and available local products** (goal) / **Published product and availability information** (resource) · Customer → Product catalogue service | *Browse and Search Products*; *Customer Browsing request* message flow | Not modelled: customer browsing is outside Use Case 1 | Supplied indirectly by T9, T10 and T17 (accurate badge, publication and availability status); customer-facing implementation planned for Task 2 |
 
---
 
## SR goals and where they are achieved
 
| SR actor | Top-level goal | Achieved by |
|---|---|---|
| Producer | Make products available for sale on the marketplace | T1, T3, T8, T12, T13, T15 |
| Marketplace Platform | Coordinate product listing and validation | T1–T5, T8, T10 |
| Marketplace Administrator | Resolve product listing and publication issues | T7, T11, T14 |
| Organic Certification Verification Service | Provide reliable organic certification verification | T4–T6 |
| Product Catalogue Service | Maintain an accurate and accessible product catalogue | T9, T10, T17 |
| Inventory Service | Maintain accurate product inventory and availability | T16–T22 |
| Seasonal Scheduler | Maintain accurate seasonal product availability | T18 |
| Notification Service | Deliver reliable notifications | T23–T25 |
| Customer Ordering Process | Process customer orders accurately | T19, T20, T23 |
| Customer | Access accurate and available local products | T26 |