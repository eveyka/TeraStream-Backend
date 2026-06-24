const admin = require('firebase-admin');
const puppeteer = require('puppeteer'); // Run: npm install puppeteer
const serviceAccount = require('C:\\Users\\Rohan\\Downloads\\housie-e92ef-firebase-adminsdk-fbsvc-df55a6b62e.json');

// Initialize Firebase Admin
if (admin.apps.length === 0) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}
const db = admin.firestore();

/**
 * Automates login to TeraBox and retrieves the fresh 'ndus' cookie.
 * 
 * IMPORTANT: TeraBox uses Google reCAPTCHA or Slider CAPTCHAs. 
 * - If run locally/manually: We launch browser in HEADFUL mode (headless: false) 
 *   so you can manually solve the CAPTCHA if it pops up.
 * - If run on a server: You would need to integrate a CAPTCHA solving service 
 *   like 2Captcha / Anti-Captcha, or keep the session alive as long as possible.
 * 
 * @param {string} email 
 * @param {string} password 
 * @returns {Promise<string|null>} The new ndus cookie value
 */
async function autoLoginTeraBox(email, password) {
  console.log(`[AutoLogin] Initializing browser for: ${email}`);
  
  const browser = await puppeteer.launch({
    headless: false, // Set to false to see the browser window and solve captcha manually
    defaultViewport: null,
    args: [
      '--no-sandbox', 
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled' // Helps bypass basic bot detection
    ]
  });

  const page = await browser.newPage();
  
  // Set realistic desktop agent
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

  try {
    // 1. Go to login page
    await page.goto('https://www.terabox.com/main?entry=login', { waitUntil: 'networkidle2', timeout: 60000 });
    console.log('[AutoLogin] Page loaded. Checking login form...');

    // Wait for the login frame or container to appear
    await page.waitForSelector('.login-panel', { timeout: 15000 }).catch(() => {});

    // Click on "Email/Phone" login tab if not active
    // TeraBox UI selectors can vary. If there is a "Phone/Email" tab, we click it.
    const emailTabSelector = 'div[class*="login-tab-item"]'; // Adjust selector if UI changes
    const tabs = await page.$$(emailTabSelector);
    for (let tab of tabs) {
      const text = await page.evaluate(el => el.textContent, tab);
      if (text.includes('Email') || text.includes('Account')) {
        await tab.click();
        await new Promise(r => setTimeout(r, 1000));
        break;
      }
    }

    // 2. Input Credentials
    console.log('[AutoLogin] Typing credentials...');
    // Standard inputs for username and password
    await page.waitForSelector('input[placeholder*="Email"]', { timeout: 5000 }).catch(() => {});
    
    // Find input elements
    const inputs = await page.$$('input');
    let emailInput = null;
    let passwordInput = null;

    for (let input of inputs) {
      const type = await page.evaluate(el => el.getAttribute('type'), input);
      const placeholder = await page.evaluate(el => el.getAttribute('placeholder') || '', input);

      if (placeholder.toLowerCase().includes('email') || placeholder.toLowerCase().includes('phone') || placeholder.toLowerCase().includes('account')) {
        emailInput = input;
      } else if (type === 'password' || placeholder.toLowerCase().includes('password')) {
        passwordInput = input;
      }
    }

    if (!emailInput || !passwordInput) {
      throw new Error("Could not find Username or Password input fields. TeraBox might have changed its UI.");
    }

    // Type email
    await emailInput.click({ clickCount: 3 });
    await emailInput.type(email);
    await new Promise(r => setTimeout(r, 500));

    // Type password
    await passwordInput.click({ clickCount: 3 });
    await passwordInput.type(password);
    await new Promise(r => setTimeout(r, 500));

    // 3. Click Login / Submit
    console.log('[AutoLogin] Clicking login button...');
    const submitBtn = await page.$('button[type="submit"]') || await page.$('.login-btn');
    if (submitBtn) {
      await submitBtn.click();
    } else {
      // Fallback: Press Enter key
      await page.keyboard.press('Enter');
    }

    // ⭐ CAPTCHA / SECURITY CHECK POINT
    console.log('[AutoLogin] Waiting for navigation... Solve CAPTCHA if it appears on the browser window!');
    
    // Wait until we reach the main dashboard (pathname usually changes to /webmaster or /main)
    // We give the admin 60 seconds to manually solve captcha if running headful
    await page.waitForFunction(
      () => window.location.href.includes('/main') || window.location.href.includes('/webmaster') || document.cookie.includes('ndus='),
      { timeout: 60000 }
    );

    console.log('[AutoLogin] Login detected! Extracting cookies...');
    
    // 4. Extract ndus Cookie
    const cookies = await page.cookies();
    const ndusCookie = cookies.find(c => c.name === 'ndus');
    
    if (ndusCookie && ndusCookie.value) {
      console.log(`[AutoLogin] SUCCESS! Found fresh ndus: ${ndusCookie.value}`);
      return ndusCookie.value;
    } else {
      throw new Error("Login succeeded but 'ndus' cookie was not found in browser context.");
    }

  } catch (err) {
    console.error(`[AutoLogin] ERROR: ${err.message}`);
    return null;
  } finally {
    // Close browser window
    await browser.close();
  }
}

/**
 * Checks database for expired cookies, logs in to get fresh ndus, and updates them.
 */
async function refreshExpiredCookiesInDb() {
  try {
    // 1. Fetch expired or inactive cookies that have email/password details
    const snapshot = await db.collection('cookies')
      .where('status', '==', 'expired') // or 'inactive'
      .get();

    if (snapshot.empty) {
      console.log('[DbSync] No expired cookies found in database.');
      return;
    }

    console.log(`[DbSync] Found ${snapshot.size} expired cookie profiles to refresh.`);

    for (let doc of snapshot.docs) {
      const data = doc.data();
      const { email, password } = data;

      if (!email || !password) {
        console.warn(`[DbSync] Skipping cookie ID "${doc.id}" because 'email' or 'password' fields are missing.`);
        continue;
      }

      // 2. Perform automated login
      const freshNdus = await autoLoginTeraBox(email, password);

      if (freshNdus) {
        // 3. Update database with new value and mark status as active
        await db.collection('cookies').doc(doc.id).update({
          value: freshNdus,
          status: 'active',
          failCount: 0,
          unsuccessCount: 0,
          updatedAt: new Date()
        });
        console.log(`[DbSync] Database updated successfully for account: ${email}`);
      } else {
        console.error(`[DbSync] Failed to renew session for account: ${email}`);
      }
    }

  } catch (err) {
    console.error('[DbSync] Critical error during database sync:', err.message);
  }
}

// Run the script
if (require.main === module) {
  refreshExpiredCookiesInDb().then(() => {
    console.log('[Script] Done.');
    process.exit(0);
  });
}

module.exports = { autoLoginTeraBox, refreshExpiredCookiesInDb };
