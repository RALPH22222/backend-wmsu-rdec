const express = require('express');
const apiRoutes = require('./routes');
const errorHandler = require('./middlewares/errorHandler');

const app = express();

// Standard middlewares
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Root route
app.get('/', (req, res) => {
  res.json({ message: 'Welcome to WMSU-RDEC Backend API' });
});

// API routes aggregator
app.use('/api', apiRoutes);

// Backward compatibility mapping for /api/test-db
const { getDbStatus } = require('./controllers/healthController');
app.get('/api/test-db', getDbStatus);

// 404 Handler for undefined routes
app.use((req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

// Global Error Handler
app.use(errorHandler);

module.exports = app;
