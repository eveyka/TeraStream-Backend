const axios = require('axios');

const workerUrl = "https://terastream-proxy.housie009.workers.dev";
const token = "846f9a85b6125cd3bf7688e1cf98a8b2:e42513a10801bfc395b07631f01620ff7a533eb2c0fb61d20f83ffd28da2d031a7f529d4f3147444815c1f28c9e07ba0e55ec031e352ce410a2e31814368fbd883caec2626709cca80721bcdfd890b92ba168d7df7359f010a785f7993884664c408542bfdd27c63b8d192f17ff52936dbf861c1e4adaeb7f35d9444d1a6fe6551163084ec6c07d131417b3d383582e0b5dc41365dd3c3ec6fc91007bca9772d871580af44793e9cff3505f02a7b426a2287c56dd474681b4b17c073a6f93b835480ce7a2876a95fbf11084c8d5e2f3908d0c5415d992268483b8e4156fad26ce1acde921c09f083b74fe7ec56aec76df393ae2cca9457026673340dcaf6abe8dd95953950c4a15500167388ae7ca3b5e20eb68f83076bff377fae0afecf0306ff1f6aacc3066e657ac0f852f0af6b5549c9f47a9a02d6aafdfbbdab2509d36d5fbff0bcab63ab0ea2cdcd926278b548ec722c287ae2f6816ddb2baca35d079042c79e6a612fdcd62e32be8b9d0ddd2e8eda186001e1662c43875bf8b184836e0c2dea3a1b3c2dbb6610ea193864bc67c7ffe0210206e016cfae66187748826e9ef3231be0e925adf80bdf6123920afe8df17805ca988678dad301bbdcca92cffaf2cff9b859281f63a9adcb9f8b88fec0e178a34f7f477f8d961fe65022d42a";

async function testWorker() {
  const url = `${workerUrl}?token=${encodeURIComponent(token)}`;
  console.log("Requesting worker url:", url);
  try {
    const res = await axios.get(url, {
      headers: {
        'Range': 'bytes=0-100',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      },
      timeout: 10000
    });
    console.log("Status:", res.status);
    console.log("Headers:", res.headers);
    console.log("Data sample:", typeof res.data === 'object' ? JSON.stringify(res.data) : res.data.substring(0, 500));
  } catch (err) {
    console.error("Error status:", err.response?.status);
    console.error("Error headers:", err.response?.headers);
    console.error("Error data:", typeof err.response?.data === 'object' ? JSON.stringify(err.response?.data) : err.response?.data?.substring(0, 500));
    console.error("Error message:", err.message);
  }
}

testWorker();
