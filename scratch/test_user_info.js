const { verifyTeraBoxCookie } = require('../src/utils/terabox');

async function testUserInfo() {
  const cookieVal = "YbGxILNpeHui9fLBK9ygAdVBnOHMYolpy4W66HdF";
  console.log(`Verifying cookie using actual verifyTeraBoxCookie function...`);
  try {
    const success = await verifyTeraBoxCookie(cookieVal);
    console.log(`✅ Cookie verified successfully!`);
  } catch (err) {
    console.log(`❌ Cookie verification failed.`);
    console.log(`   Error: ${err.message}`);
  }
}

testUserInfo().then(() => process.exit(0));
