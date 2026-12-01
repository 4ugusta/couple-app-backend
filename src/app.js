require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');
const http = require('http');

const connectDB = require('./config/database');
const { initializeSocket } = require('./config/socket');
const { initializeFirebase } = require('./services/push');
const { setupGraphQL } = require('./graphql');

// Import middleware
const versionCheck = require('./middleware/versionCheck');

// Import routes
const authRoutes = require('./routes/auth');
const userRoutes = require('./routes/users');
const connectionRoutes = require('./routes/connections');
const statusRoutes = require('./routes/status');
const notificationRoutes = require('./routes/notifications');
const locationRoutes = require('./routes/location');
const cycleRoutes = require('./routes/cycle');
const subscriptionRoutes = require('./routes/subscription');
const questionRoutes = require('./routes/questions');
const togetherRoutes = require('./routes/together');
const accountRoutes = require('./routes/account');

const app = express();
const server = http.createServer(app);

// Initialize Socket.IO
initializeSocket(server);

// Initialize Firebase for push notifications
initializeFirebase();

// Connect to MongoDB
connectDB();

// Initialize GraphQL
setupGraphQL(app).catch(err => {
  console.error('Failed to setup GraphQL:', err);
});

// Middleware
app.use(helmet());
app.use(cors());

app.use(express.json({ limit: '64kb' }));

app.use(express.urlencoded({ extended: true }));

// Pictures the app shows (the date idea cards). Files never change under a name, so caches may keep them.
app.use('/media', express.static(path.join(__dirname, 'public'), { maxAge: '30d', immutable: true, index: false }));

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Version check for all API routes (rejects old app versions)
app.use('/api', versionCheck);

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/connections', connectionRoutes);
app.use('/api/status', statusRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/location', locationRoutes);
app.use('/api/cycle', cycleRoutes);
app.use('/api/questions', questionRoutes);
app.use('/api/subscription', subscriptionRoutes);
app.use('/api/together', togetherRoutes);
app.use('/', accountRoutes);

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Error handler
app.use((err, req, res, next) => {
  console.error('Error:', err);
  res.status(err.status || 500).json({
    error: err.message || 'Internal server error'
  });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
});

module.exports = { app, server };
