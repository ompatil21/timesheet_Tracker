require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const mongoSanitize = require('express-mongo-sanitize');
const errorHandler = require('./middleware/errorHandler');
const connectDB = require('./config/db');
const authRoutes = require('./routes/authRoutes');
const clientRoutes = require('./routes/clientRoutes');
const timeLogRoutes = require('./routes/timeLogRoutes');
const payslipRoutes = require('./routes/payslipRoutes');
const syncRoutes = require('./routes/syncRoutes');
const { startSyncScheduler } = require('./jobs/syncScheduler');
const { startKeepAlive } = require('./jobs/keepAlive');
const { oauthRouter, requireMcpAuth } = require('./mcp/oauth');
const { handleMcpRequest } = require('./mcp/server');
const asyncHandler = require('./utils/asyncHandler');

const app = express();
const PORT = process.env.PORT || 5000;

// Production runs behind a platform load balancer (Render/Railway/etc.) —
// trust the first hop so req.ip and rate limiting see the real client IP.
// Harmless locally (no proxy involved).
app.set('trust proxy', 1);

// Connect to MongoDB
connectDB();

// Middleware
app.use(helmet());

// Claude connector (MCP + OAuth). Mounted before the browser CORS allowlist:
// Claude calls these from its own servers and apps, not from our frontend,
// and they authenticate with OAuth bearer tokens rather than cookies.
const mcpCors = cors({ origin: true, exposedHeaders: ['WWW-Authenticate', 'Mcp-Session-Id'] });
app.use(['/.well-known', '/oauth', '/mcp'], mcpCors);
app.use(oauthRouter);
app.post('/mcp', express.json({ limit: '1mb' }), asyncHandler(requireMcpAuth), mongoSanitize(), asyncHandler(handleMcpRequest));
// Stateless server: no SSE stream or sessions to resume or end.
app.all('/mcp', (req, res) => {
  res.set('Allow', 'POST').status(405).json({ error: 'Method not allowed' });
});

const allowedOrigins = [
  'http://localhost:3000',
  process.env.FRONTEND_URL
].filter(Boolean);

app.use(cors({ 
  origin: function (origin, callback) {
    if (!origin || allowedOrigins.indexOf(origin) !== -1) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  }, 
  credentials: true 
}));
app.use(express.json());
app.use(mongoSanitize());

// Brute-force protection on auth endpoints (login/register)
const authLimiter = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS, 10) || 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests, please try again later' },
});

// Routes
app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/clients', clientRoutes);
app.use('/api/timelogs', timeLogRoutes);
app.use('/api/payslips', payslipRoutes);
app.use('/api/sync', syncRoutes);

// Test Route
app.get('/', (req, res) => {
  res.send('Timesheet Tracker API is running securely!');
});

// Health check — target of the keep-alive ping, no DB access
app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Global error handler — must be registered after all routes
app.use(errorHandler);

// Background Humanforce ICS sync (every 15 min)
startSyncScheduler();

// Self-ping so Render's free tier doesn't spin the service down (no-op locally)
startKeepAlive();

// Start Server
app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
