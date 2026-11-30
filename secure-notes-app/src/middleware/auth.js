const jwt = require('jsonwebtoken');

const JWT_SECRET =
  process.env.JWT_SECRET ||
  'super_secret_jwt_signing_key_for_secure_notes_production_hardening_2026';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '2h';

function generateToken(user) {
  return jwt.sign(
    {
      id: user._id.toString(),
      email: user.email,
      name: user.name,
      role: user.role
    },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );
}

function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized',
      message: 'Authentication token missing. Supply Authorization: Bearer <token>'
    });
  }

  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({
        success: false,
        error: 'TokenExpired',
        message: 'JWT token has expired. Please log in again.'
      });
    }
    return res.status(401).json({
      success: false,
      error: 'InvalidToken',
      message: 'Invalid JWT token signature.'
    });
  }
}

module.exports = {
  generateToken,
  authenticateToken
};
