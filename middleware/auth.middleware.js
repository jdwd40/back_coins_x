const jwt = require('jsonwebtoken');
const { selectUserById, isUserDisabled } = require('../models/users.model');
const { getJwtSecret } = require('../utils/jwtSecret');

exports.authenticateToken = async (req, res, next) => {
  try {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

    if (!token) {
      return res.status(401).json({ msg: 'Authentication required' });
    }

    const decoded = jwt.verify(token, getJwtSecret());
    const user = await selectUserById(decoded.user_id);

    if (!user || await isUserDisabled(user.user_id)) {
      return res.status(401).json({ msg: 'Invalid token' });
    }

    // Add user to request object for use in protected routes
    req.user = user;
    next();
  } catch (err) {
    if (err.name === 'JsonWebTokenError') {
      return res.status(401).json({ msg: 'Invalid token' });
    }
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ msg: 'Token expired' });
    }
    next(err);
  }
};
