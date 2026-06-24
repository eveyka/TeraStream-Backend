const { selectCookieForUser } = require('../src/routes/admin');

async function run() {
  console.log('--- TESTING TIERED COOKIE SELECTION ---');

  // Test Case 1: Premium user (via role === 'premium')
  console.log('\n[Case 1] Premium User (role: "premium"):');
  const resPremiumRole = await selectCookieForUser({ role: 'premium' });
  console.log('Result:', resPremiumRole);

  // Test Case 2: Premium user (via plan === 'premium')
  console.log('\n[Case 2] Premium User (plan: "premium"):');
  const resPremiumPlan = await selectCookieForUser({ plan: 'premium' });
  console.log('Result:', resPremiumPlan);

  // Test Case 3: Admin user (role === 'admin')
  console.log('\n[Case 3] Admin User (role: "admin"):');
  const resAdmin = await selectCookieForUser({ role: 'admin' });
  console.log('Result:', resAdmin);

  // Test Case 4: Normal user (role === 'user')
  console.log('\n[Case 4] Normal User (role: "user"):');
  const resUser = await selectCookieForUser({ role: 'user' });
  console.log('Result:', resUser);

  // Test Case 5: Guest user (role === 'guest')
  console.log('\n[Case 5] Guest User (role: "guest"):');
  const resGuest = await selectCookieForUser({ role: 'guest' });
  console.log('Result:', resGuest);

  process.exit(0);
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
