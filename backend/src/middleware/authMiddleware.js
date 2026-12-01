const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authorization token is required' });
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return res.status(401).json({ error: 'Authorization token is required' });
  }

  const secret = process.env.JWT_SECRET;
  if (!secret) {
    return next(new Error('JWT_SECRET environment variable is not configured'));
  }

  try {
    const decoded = jwt.verify(token, secret);
    if (!decoded || !decoded.orgId || !decoded.userId || !mongoose.Types.ObjectId.isValid(decoded.orgId)) {
      return res.status(401).json({ error: 'Invalid token payload' });
    }

    req.orgId = decoded.orgId;
    req.user = {
      userId: decoded.userId,
      email: decoded.email,
      role: decoded.role,
      orgId: decoded.orgId,
    };

    return next();
  } catch (err) {
    if (err.name === 'TokenExpiredError' || err.name === 'JsonWebTokenError') {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    return next(err);
  }
}

module.exports = authMiddleware;
