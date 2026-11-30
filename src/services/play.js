const { GoogleAuth } = require('google-auth-library');

/* Google Play Developer API, read only: is this subscription purchase real, and until when. Uses a service
 * account that Play Console has been given "View financial data" for (env GOOGLE_PLAY_SERVICE_ACCOUNT, the JSON
 * key). Without it, every check fails loudly with PLAY_NOT_CONFIGURED rather than granting anything. */

const PACKAGE = process.env.PLAY_PACKAGE_NAME || 'com.sars.couple_app';
const PRODUCT = 'pulse_premium';
const PLANS = [
  { id: 'monthly', period: 'P1M', usd: 4.99 },
  { id: 'yearly', period: 'P1Y', usd: 39.99 }
];

let client = null;
async function http() {
  if (client) return client;
  const raw = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT;
  if (!raw) {
    const e = new Error('GOOGLE_PLAY_SERVICE_ACCOUNT is not set');
    e.code = 'PLAY_NOT_CONFIGURED';
    throw e;
  }
  const auth = new GoogleAuth({ credentials: JSON.parse(raw), scopes: ['https://www.googleapis.com/auth/androidpublisher'] });
  client = await auth.getClient();
  return client;
}

async function verifySubscription(token) {
  const c = await http();
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}/purchases/subscriptionsv2/tokens/${encodeURIComponent(token)}`;
  let data;
  try {
    ({ data } = await c.request({ url }));
  } catch (err) {
    if (err.response?.status === 400 || err.response?.status === 404 || err.response?.status === 410) {
      const e = new Error('Purchase not found');
      e.code = 'PLAY_INVALID';
      throw e;
    }
    throw err;
  }
  const item = (data.lineItems || []).find((l) => l.productId === PRODUCT);
  if (!item) {
    const e = new Error('Purchase is not for Pulse Premium');
    e.code = 'PLAY_INVALID';
    throw e;
  }
  const expiry = item.expiryTime ? new Date(item.expiryTime) : null;
  const state = data.subscriptionState;
  const active = Boolean(expiry && expiry > new Date()) && ['SUBSCRIPTION_STATE_ACTIVE', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'SUBSCRIPTION_STATE_CANCELED'].includes(state);
  return { active, expiry, state };
}

module.exports = { verifySubscription, PACKAGE, PRODUCT, PLANS };
