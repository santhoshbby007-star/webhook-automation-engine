const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Organization, User } = require('../models');

const VALID_PLAN_TIERS = new Set(['free', 'pro', 'enterprise']);
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function signToken(user) {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    const err = new Error('JWT_SECRET environment variable is not configured');
    err.status = 500;
    throw err;
  }

  return jwt.sign(
    {
      userId: user._id.toString(),
      orgId: user.orgId.toString(),
      role: user.role,
      email: user.email,
    },
    secret,
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
  );
}

async function register(req, res, next) {
  try {
    const organizationName = (
      req.body?.organizationName ||
      req.body?.orgName ||
      req.body?.name ||
      ''
    ).trim();
    const email = typeof req.body?.email === 'string' ? req.body.email.toLowerCase().trim() : '';
    const password = req.body?.password;
    const planTier = req.body?.planTier || 'free';

    if (!organizationName) {
      return res.status(400).json({ error: 'organizationName is required' });
    }

    if (!email || !EMAIL_REGEX.test(email)) {
      return res.status(400).json({ error: 'A valid email is required' });
    }

    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long' });
    }

    if (!VALID_PLAN_TIERS.has(planTier)) {
      return res.status(400).json({ error: 'planTier must be one of: free, pro, enterprise' });
    }

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const organization = await Organization.create({
      name: organizationName,
      planTier,
    });

    let user;
    try {
      user = await User.create({
        email,
        passwordHash,
        role: 'admin',
        orgId: organization._id,
      });
    } catch (createUserErr) {
      // Compensating rollback for standalone MongoDB (no replica set transactions)
      await Organization.deleteOne({ _id: organization._id }).catch(() => {});
      if (createUserErr.code === 11000) {
        return res.status(409).json({ error: 'An account with this email already exists' });
      }
      throw createUserErr;
    }

    const token = signToken(user);

    return res.status(201).json({
      token,
      organization: {
        id: organization._id,
        name: organization.name,
        apiKey: organization.apiKey,
        planTier: organization.planTier,
        createdAt: organization.createdAt,
      },
      user: {
        id: user._id,
        email: user.email,
        role: user.role,
        orgId: user.orgId,
        createdAt: user.createdAt,
      },
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: 'Duplicate resource conflict' });
    }
    return next(err);
  }
}

async function login(req, res, next) {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.toLowerCase().trim() : '';
    const password = req.body?.password;

    if (!email || typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const user = await User.findOne({ email });
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const isValid = await bcrypt.compare(password, user.passwordHash);
    if (!isValid) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const organization = await Organization.findOne({ _id: user.orgId });
    if (!organization) {
      return res.status(401).json({ error: 'Organization not found for user' });
    }

    const token = signToken(user);

    return res.status(200).json({
      token,
      user: {
        id: user._id,
        email: user.email,
        role: user.role,
        orgId: user.orgId,
      },
      organization: {
        id: organization._id,
        name: organization.name,
        apiKey: organization.apiKey,
        planTier: organization.planTier,
      },
    });
  } catch (err) {
    return next(err);
  }
}

async function me(req, res, next) {
  try {
    const user = await User.findOne({ _id: req.user.userId, orgId: req.orgId }).select('-passwordHash');
    const organization = await Organization.findOne({ _id: req.orgId });

    if (!user || !organization) {
      return res.status(404).json({ error: 'Account or organization not found' });
    }

    return res.status(200).json({
      user: {
        id: user._id,
        email: user.email,
        role: user.role,
        orgId: user.orgId,
        createdAt: user.createdAt,
      },
      organization: {
        id: organization._id,
        name: organization.name,
        apiKey: organization.apiKey,
        planTier: organization.planTier,
        createdAt: organization.createdAt,
      },
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  register,
  login,
  me,
};
