const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { Server } = require('socket.io');

let io = null;

function socketAuthMiddleware(socket, next) {
  try {
    const token = socket.handshake?.auth?.token;
    if (typeof token !== 'string' || !token.trim()) {
      return next(new Error('Authentication token is required'));
    }

    const secret = process.env.JWT_SECRET;
    if (!secret) {
      return next(new Error('JWT_SECRET environment variable is not configured'));
    }

    const decoded = jwt.verify(token.trim(), secret);
    if (!decoded || !decoded.orgId || !decoded.userId || !mongoose.Types.ObjectId.isValid(decoded.orgId)) {
      return next(new Error('Invalid authentication token payload'));
    }

    socket.orgId = decoded.orgId;
    socket.user = {
      userId: decoded.userId,
      email: decoded.email,
      role: decoded.role,
      orgId: decoded.orgId,
    };

    return next();
  } catch (_err) {
    return next(new Error('Invalid or expired authentication token'));
  }
}

function initSocket(httpServer, options = {}) {
  io = new Server(httpServer, {
    cors: {
      origin: options.corsOrigin || process.env.CORS_ORIGIN || '*',
      methods: ['GET', 'POST'],
    },
  });

  io.use(socketAuthMiddleware);

  io.on('connection', (socket) => {
    const room = `org:${socket.orgId}`;
    socket.join(room);
  });

  return io;
}

function getIO() {
  return io;
}

function setIO(customIo) {
  io = customIo;
}

function emitDeliveryUpdate(orgId, logPayload) {
  if (!io || !orgId) {
    return false;
  }

  io.to(`org:${String(orgId)}`).emit('delivery:update', logPayload);
  return true;
}

async function closeSocket() {
  if (io) {
    await new Promise((resolve) => io.close(() => resolve()));
    io = null;
  }
}

module.exports = {
  socketAuthMiddleware,
  initSocket,
  getIO,
  setIO,
  emitDeliveryUpdate,
  closeSocket,
};
