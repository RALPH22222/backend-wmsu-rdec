const path = require('path');
const express = require('express');
const apiRoutes = require('./routes');
const errorHandler = require('./middlewares/error/errorHandler');

const app = express();

// Serve static uploads
app.use('/uploads', express.static(path.join(__dirname, '../public/uploads')));

// CORS middleware
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  res.header('Access-Control-Allow-Credentials', 'true');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// Standard middlewares
// A 15 MB memo expands to roughly 20 MB when encoded as a data URL in JSON.
app.post('/api/calls', express.json({ limit: '22mb' }));
app.put('/api/calls/:id', express.json({ limit: '22mb' }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));


// Root route
app.get('/', (req, res) => {
  res.json({ message: 'Welcome to WMSU-RDEC Backend API' });
});

// API routes aggregator
app.use('/api', apiRoutes);

// Backward compatibility mapping for /api/test-db
const { getDbStatus } = require('./controllers/common/healthController');
app.get('/api/test-db', getDbStatus);

// 404 Handler for undefined routes
app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

// Global Error Handler
app.use(errorHandler);

module.exports = app;
