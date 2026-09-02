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
```

---

## 🏃 Running the Application

### Start Development Server
Starts the Express server with `nodemon` for auto-reloading upon file changes:
```bash
npm start
```
The server will run on `http://localhost:3000`.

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

---


