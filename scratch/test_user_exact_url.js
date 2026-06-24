const axios = require('axios');

async function testUserUrl() {
  const url = "https://dm.1024tera.com/share/download?clientfrom=h5&psign=0&pcftoken=ed88106e1eed04774893d2d66867cab2&clienttype=0&channel=dubox&scene=purchased_list&shareid=68259415411&sign=aa7e9cb3393098e21ae689b0b14363652d49282c&timestamp=1782217394&app_id=250528&web=1&jsToken=6B01BB5D90E9CE0A63A3FCDC7C2593AEB214E614C93713D80F2F40500C2E5CA691304D9C10AF590EDBEE46DF4C9DB23381A181A9C813A5033A5C3548222505DF&dp-logid=48538100752967790001";
  const ndus = "YSAlWBNpeHuiZXYMz8OV2LS1Uy-R-jPjH1kLU79a";
  const cookieStr = `ndus=${ndus}; lang=en;`;
  const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

  console.log("Requesting exact user URL...");
  try {
    const res = await axios.get(url, {
      maxRedirects: 0,
      validateStatus: () => true,
      headers: {
        "User-Agent": UA,
        "Cookie": cookieStr,
        "Accept": "application/json",
        "Referer": "https://www.1024tera.com/"
      }
    });

    console.log(`Response Status: ${res.status}`);
    console.log(`Response Headers:`, JSON.stringify(res.headers, null, 2));
    console.log(`Response Data:`, JSON.stringify(res.data, null, 2));
  } catch (err) {
    console.error("❌ Request failed:", err.message);
  }
}

testUserUrl().then(() => process.exit(0));
