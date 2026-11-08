# WMSU-RDEC Backend API

Backend REST API for the WMSU-RDEC project built with **Node.js**, **Express**, and **Supabase**.

---

## 🚀 Features

- **Express.js API Architecture**: Clean separation of concerns using MVC pattern (routes, controllers, config, middlewares).
- **Supabase Integration**: Direct communication with Supabase database using `@supabase/supabase-js`.
- **Global Error Handling**: Standardized error management for uncaught API exceptions.
- **Database Diagnostic Script**: CLI utility to test Supabase connection.

---

## 🛠️ Tech Stack

- **Node.js** (v18+)
- **Express** (v5.x)
- **Supabase JS Client** (`@supabase/supabase-js`)
- **dotenv** (Environment variable management)
- **Nodemon** (Development hot-reloading)

---

## 📁 Project Structure

```
backend-wmsu-rdec/
├── src/
│   ├── config/
│   │   └── supabase.js          # Supabase client configuration
│   ├── controllers/
│   │   └── healthController.js  # Controller logic for API & DB health checks
│   ├── middlewares/
│   │   └── errorHandler.js      # Global Express error handling middleware
│   ├── routes/
│   │   ├── healthRoutes.js      # Health check router (/api/health, /api/health/db)
│   │   └── index.js             # Main API router aggregator
│   └── app.js                   # Express application setup & middleware configuration
├── scripts/
│   └── testConnection.js        # Standalone CLI script for database diagnostic checks
├── .env                         # Local environment variables (do not commit)
├── .env.example                 # Template for required environment variables
├── index.js                     # Main entry point (starts server)
├── package.json                 # Project dependencies and scripts
└── README.md                    # Project documentation
```

---

## ⚙️ Prerequisites & Setup

### 1. Clone the repository and navigate into the directory
```bash
cd backend-wmsu-rdec
```

### 2. Install dependencies
```bash
npm install
```

### 3. Environment Configuration
Create a `.env` file in the root directory by copying `.env.example`:

```bash
cp .env.example .env
```

Configure your environment variables inside `.env`:
```env
PORT=3000
SUPABASE_URL=https://your-project-ref.supabase.co
SUPABASE_ANON_KEY=your-supabase-anon-key
SUPABASE_SERVICE_ROLE_KEY=your-server-only-service-role-key
```

`SUPABASE_SERVICE_ROLE_KEY` bypasses Row Level Security and is used by backend routes, including pipeline and memorandums; it must never reach the frontend (no `VITE_` variable, no client bundle). Protected role routes answer 503 without it.

### Memorandums migration

Apply [`sql/memorandums.sql`](sql/memorandums.sql) in the Supabase SQL editor before saving, listing, uploading, or recalling portal memorandums. The migration is safe to rerun when the table already exists. Run only that migration file, not the full root `schema.sql`; the schema file records the expected database structure.

Generated previews and Word downloads work without this migration. Saving a generated memorandum requires the `memorandums` table; a persistence failure reports an error instead of claiming the memo was dispatched.

The table has Row Level Security enabled and grants only `SELECT`, `INSERT`, and `DELETE` to the backend `service_role`. Browser roles have no direct access. The memo API checks the current database role, restricts writes to RPDU/Admin, and allows proponents to read only memos for their own proposals and general advisories.

---

## 🏃 Running the Application

### Start Development Server
Starts the Express server with `nodemon` for auto-reloading upon file changes:
```bash
npm start
```
The server will run on `http://localhost:3000`.

### Run Tests
Runs the pipeline rule and query-shaping tests with Node's built-in test runner (`node --test "tests/**/*.test.js"`):
```bash
npm test
```

### Test Supabase Database Connection
Runs the database diagnostic script to verify connection to Supabase via CLI:
```bash
npm run test:db
```

---

## 📡 API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/` | Root endpoint welcome message |
| `GET` | `/api/health` | Returns server status and current timestamp |
| `GET` | `/api/health/db` | Verifies and returns Supabase database connection status |
| `GET` | `/api/test-db` | Alias endpoint for database connectivity check |

### Pipeline endpoints

Technical evaluation pipeline for detailed proposals. Every route requires a Supabase Bearer token and the listed `users.role`; any other role gets 403. Multipart routes accept PDF or Word files (`.pdf`, `.doc`, `.docx`) up to 15 MB each; the NDA upload accepts PDF or image scans only (`.pdf`, `.jpg`, `.png`, `.webp`, `.gif`).

| Method | Endpoint | Role | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/pipeline/proposals` | RPDU, ADMIN | Lists detailed proposals with their panel, evaluations, revisions, and status history |
| `GET` | `/api/pipeline/proposals/:id` | RPDU, ADMIN | One detailed proposal |
| `GET` | `/api/pipeline/evaluators` | RPDU, ADMIN | Evaluators available for assignment |
| `POST` | `/api/pipeline/proposals/:id/reviews` | RPDU, ADMIN | Assigns an evaluator (`{ evaluatorId }`); at most 3 per proposal |
| `DELETE` | `/api/pipeline/reviews/:reviewId` | RPDU, ADMIN | Removes an evaluator who has not yet submitted |
| `PUT` | `/api/pipeline/proposals/:id/anonymity` | RPDU, ADMIN | Records or clears RPDU's manuscript anonymity check (`{ checked }`); the third evaluator cannot be assigned until it is recorded |
| `PUT` | `/api/pipeline/proposals/:id/project-period` | RPDU, ADMIN | Sets the project period after the technical review; locked once the contract is notarized (`{ startDate, durationMonths }`) |
| `PUT` | `/api/pipeline/reviews/:reviewId/nda-check` | RPDU, ADMIN | Verifies or rejects an evaluator's uploaded NDA (`{ outcome: 'VERIFIED' | 'REJECTED', note? }`, a rejection needs a note); 409 when the NDA was re-uploaded or checked meanwhile |
| `PUT` | `/api/pipeline/proposals/:id/revisions/:revisionId/check` | RPDU, ADMIN | Records or clears the cross-check of a revision against its action sheet (`{ checked, note? }`); locked once the proposal is rejected or forwarded |
| `POST` | `/api/pipeline/proposals/:id/forward` | RPDU, ADMIN | Forwards an approved proposal to the Research Ethics Office once every gateway item passes (409 with `items` otherwise) |
| `PUT` | `/api/pipeline/proposals/:id/action-sheets/:round` | RPDU, ADMIN | Builds or rebuilds the consolidated Proposal Action Sheet (WMSU-RPDU-FR-007.00) for the round (`{ points: { [pointId]: string }, otherComments }`); generates and stores the .docx; only while a revision is requested for that round |
| `PUT` | `/api/pipeline/proposals/:id/summaries/:round` | RPDU Head, ADMIN | Saves the round's evaluation summary draft (`{ points: { [pointId]: string }, remarks, coverNote }`); only while the proposal awaits its summary for the current round, until published |
| `POST` | `/api/pipeline/proposals/:id/summaries/:round/publish` | RPDU Head, ADMIN | Publishes the summary: stores the report, syncs seat statuses, applies the computed outcome; generates the Action Sheet when revision is requested (same body, `coverNote` required; may return `warning` when the Action Sheet could not be generated) |
| `POST` | `/api/pipeline/proposals/:id/clarifications` | RPDU, ADMIN | Replies in the round's clarification thread (`{ round, body }`, up to 2,000 characters); only while a revision is requested for that round |
| `GET` | `/api/pipeline/my-reviews` | EVALUATOR | The caller's assigned reviews, anonymized (double-blind) |
| `GET` | `/api/pipeline/my-reviews/:reviewId` | EVALUATOR | One assigned review, anonymized |
| `GET` | `/api/pipeline/my-reviews/:reviewId/nda-template` | EVALUATOR | Downloads the Technical Reviewer Non-Disclosure Undertaking (.docx) pre-filled with the blind code, title and the caller's name; requires an accepted invitation |
| `POST` | `/api/pipeline/my-reviews/:reviewId/nda` | EVALUATOR | Uploads the signed NDA (multipart: `nda`, PDF or image scan); replaces an unchecked or rejected one, refused once verified; returns the review (201) |
| `POST` | `/api/pipeline/my-reviews/:reviewId/submissions` | EVALUATOR | Submits the evaluation for the current round (multipart: `assessment_file`, `action_sheet_file`); requires an accepted invitation and a verified NDA |
| `POST` | `/api/pipeline/my-reviews/:reviewId/response` | EVALUATOR | Accepts (`{ accept: true, declaration: true }`) or declines (`{ accept: false, reason, note? }`, reason `CONFLICT_OF_INTEREST`, `UNAVAILABLE`, `OUTSIDE_EXPERTISE` or `OTHER`) the invitation; a decline frees the seat and returns `{ declined: true }` |
| `GET` | `/api/pipeline/my-proposals` | PROPONENT | The caller's detailed proposals plus concepts eligible for a detailed submission and concepts still pending the AIHR / en banc |
| `POST` | `/api/pipeline/proposals` | PROPONENT | Submits a detailed proposal for a passed concept (multipart: `conceptProposalId`, `detailed_file`, `anonymity_attested` = `true`) |
| `POST` | `/api/pipeline/proposals/:id/revisions` | PROPONENT | Uploads a revision while revision is requested (multipart: `revised_file`, `action_sheet_file`, `revision_history_file`, `anonymity_attested` = `true`, optional `notes`) |
| `POST` | `/api/pipeline/my-proposals/:id/clarifications` | PROPONENT | Asks RPDU a question in the round's clarification thread (`{ round, body }`, up to 2,000 characters); only while a revision is requested for that round |

Schema changes behind these routes are logged in [`docs/schema-additions-2026-10-12.md`](docs/schema-additions-2026-10-12.md).

### AIHR endpoints

Agency In-House Review (AIHR) verdicts and en banc deliberation for concepts that passed preliminary screening (tables `aihr_results` and `en_banc_decisions`). Every route requires a Supabase Bearer token and the RPDU or ADMIN role. Validation errors answer 400 `{ message, errors }`; an unknown or not-PASS-screened concept answers 404; a refused action answers 409 with the reason.

| Method | Endpoint | Role | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/aihr/concepts` | RPDU, ADMIN | Every PASS-screened concept with its AIHR stage, verdict, en banc decision, and detailed proposal, newest screening first |
| `PUT` | `/api/aihr/concepts/:id/verdict` | RPDU, ADMIN | Logs or corrects the AIHR verdict (multipart: `verdict` = `PASS` / `CONDITIONALLY_APPROVED` / `FAIL`, optional `score` 0-100, `presentedOn` YYYY-MM-DD, `remarks`, and `scoresheet_file`, required when no result exists yet); may add a top-level `warning` about the 70-point mark |
| `PUT` | `/api/aihr/concepts/:id/deliberation` | RPDU, ADMIN | Records or changes the en banc decision for a conditionally approved concept (`{ outcome, note?, deliberatedOn? }`, outcome `APPROVED_FOR_IMPLEMENTATION` / `NOT_APPROVED`). `APPROVED_FOR_IMPLEMENTATION` issues (or replaces) the `EN_BANC_NOTICE` letter to the proponent and emails it when SMTP is configured, with the portal link built on `FRONTEND_URL`; `NOT_APPROVED` retracts the portal copy; the top-level `warning` reports email delivery or that an emailed notice was recalled |
| `DELETE` | `/api/aihr/concepts/:id/deliberation` | RPDU, ADMIN | Withdraws the en banc decision while no detailed proposal has been submitted; retracts the `EN_BANC_NOTICE` portal copy first, and `warning` notes when that notice had already been emailed |

### Budget (step 8)

RPDU prepares the Line-Item Budget (LIB) for a proposal after its technical clearance; the proponent only reads it. Every route requires a Supabase Bearer token.

| Method | Endpoint | Role | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/proponent/budget-allocations` | RPDU, ADMIN | Saves the LIB for a proposal (`{ proposalId, libItems, metadata?, expectedUpdatedAt? }`); totals are recomputed on the server; 400 over the ceiling, 409 when accepted or changed meanwhile |
| `GET` | `/api/proponent/budget-allocations` | Any signed-in proponent (own) | One entry per own detailed proposal, `allocation` null when no LIB exists yet |
| `GET` | `/api/proponent/budget-allocations/proposal/:id` | Owner, RPDU, ADMIN | The LIB of one detailed proposal (`data: null` for any other caller) |
| `GET` | `/api/rpdu/budget-allocations` | RPDU, ADMIN | Every LIB with proponent and proposal details |
| `GET` | `/api/rpdu/budget-allocations/eligible` | RPDU, ADMIN | Cleared proposals (technical clearance issued, concept on file) with no LIB yet, newest clearance first: code, title, proponent, department, duration and ceiling |
| `GET` | `/api/rpdu/budget-allocations/:id` | RPDU, ADMIN | One LIB |
| `POST` | `/api/rpdu/budget-allocations/:id/review` | RPDU, ADMIN | Accepts or rejects the LIB (`{ decision, remarks?, … }`) |
| `POST` | `/api/rpdu/budget-allocations/:id/reopen` | RPDU, ADMIN | Reopens an accepted LIB for editing; 409 once the contract is notarized |

---


