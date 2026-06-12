const { db } = require('../config/firebase');

/**
 * Middleware to validate Developer API Keys and enforce subscription limits.
 */
async function checkApiKey(req, res, next) {
  const apiKey = req.headers['x-api-key'] || req.query.key;

  if (!apiKey) {
    return res.status(401).json({
      status: 'error',
      message: 'Unauthorized. x-api-key header or key query parameter is missing.'
    });
  }

  try {
    // Look up user by apiKey
    const snapshot = await db.collection('users').where('apiKey', '==', apiKey).limit(1).get();

    if (snapshot.empty) {
      return res.status(401).json({
        status: 'error',
        message: 'Unauthorized. Invalid API Key.'
      });
    }

    const userDoc = snapshot.docs[0];
    const userData = userDoc.data();
    const plan = userData.developerPlan || { status: 'inactive' };

    // Validate Plan status
    if (plan.status !== 'active') {
      return res.status(403).json({
        status: 'error',
        message: `Forbidden. API Key status is ${plan.status || 'inactive'}. Please contact administrator.`
      });
    }

    // Validate Expiration Date
    if (plan.expiresAt) {
      const expiryDate = new Date(plan.expiresAt);
      if (expiryDate < new Date()) {
        return res.status(403).json({
          status: 'error',
          message: 'Forbidden. API Key subscription has expired.'
        });
      }
    }

    // Validate Request Limits
    const limit = plan.requestLimit || 0;
    const used = plan.requestUsed || 0;

    if (used >= limit) {
      return res.status(429).json({
        status: 'error',
        message: 'Too Many Requests. API request limit exceeded for the current billing cycle.'
      });
    }

    // Atomically increment request counter
    const newUsed = used + 1;
    await db.collection('users').doc(userData.uid).update({
      'developerPlan.requestUsed': newUsed
    });

    // Attach developer user context
    req.user = userData;
    next();
  } catch (error) {
    console.error('[API Key Middleware] Error:', error.message);
    res.status(500).json({ status: 'error', message: 'Internal server error validating API Key.' });
  }
}

module.exports = { checkApiKey };
