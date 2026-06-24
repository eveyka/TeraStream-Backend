/**
 * Automates login to TeraBox and retrieves the fresh 'ndus' cookie.
 * 
 * @param {string} email 
 * @param {string} password 
 * @returns {Promise<string|null>} The new ndus cookie value
 */
async function autoLoginTeraBox(email, password) {
  const puppeteer = require('puppeteer');
  console.log(`[AutoLogin] Initializing browser for: ${email}`);
  
  const browser = await puppeteer.launch({
    headless: false, // In local/VPS environments, headless: false lets admin solve CAPTCHAs
    defaultViewport: null,
    args: [
      '--no-sandbox', 
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled' // Bypass basic bot detection
    ]
  });

  const page = await browser.newPage();
  
  // Set realistic desktop user-agent
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

  try {
    // 1. Navigate to login page
    await page.goto('https://www.terabox.com/main?entry=login', { waitUntil: 'networkidle2', timeout: 60000 });
    console.log('[AutoLogin] Login page loaded.');

    // Wait for the login panel to appear
    await page.waitForSelector('.login-panel', { timeout: 15000 }).catch(() => {});

    // 2. Select Email/Account Tab
    const emailTabSelector = 'div[class*="login-tab-item"]';
    const tabs = await page.$$(emailTabSelector);
    for (let tab of tabs) {
      const text = await page.evaluate(el => el.textContent, tab);
      if (text.includes('Email') || text.includes('Account')) {
        await tab.click();
        await new Promise(r => setTimeout(r, 1000));
        break;
      }
    }

    // 3. Input credentials
    console.log('[AutoLogin] Finding input elements...');
    await page.waitForSelector('input', { timeout: 5000 });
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
      throw new Error("Could not locate email or password input fields on the TeraBox login form.");
    }

    // Type email
    await emailInput.click({ clickCount: 3 });
    await emailInput.type(email);
    await new Promise(r => setTimeout(r, 500));

    // Type password
    await passwordInput.click({ clickCount: 3 });
    await passwordInput.type(password);
    await new Promise(r => setTimeout(r, 500));

    // 4. Click Submit / Login
    console.log('[AutoLogin] Submitting form...');
    const submitBtn = await page.$('button[type="submit"]') || await page.$('.login-btn');
    if (submitBtn) {
      await submitBtn.click();
    } else {
      await page.keyboard.press('Enter');
    }

    // 5. Wait for successful login (wait until URL matches '/main' or cookie is present)
    console.log('[AutoLogin] Waiting for login redirection... Please solve any CAPTCHA if it appears.');
    
    await page.waitForFunction(
      () => window.location.href.includes('/main') || window.location.href.includes('/webmaster') || document.cookie.includes('ndus='),
      { timeout: 60000 }
    );

    console.log('[AutoLogin] Redirected. Fetching cookies...');

    // 6. Extract ndus Cookie
    const cookies = await page.cookies();
    const ndusCookie = cookies.find(c => c.name === 'ndus');
    
    if (ndusCookie && ndusCookie.value) {
      console.log(`[AutoLogin] Success: found fresh ndus: ${ndusCookie.value}`);
      return ndusCookie.value;
    } else {
      throw new Error("Login completed, but 'ndus' cookie was missing.");
    }

  } catch (err) {
    console.error(`[AutoLogin] Error: ${err.message}`);
    return null;
  } finally {
    await browser.close();
    console.log('[AutoLogin] Browser closed.');
  }
}

module.exports = { autoLoginTeraBox };
