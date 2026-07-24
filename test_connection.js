const axios = require('axios');
const { wrapper } = require('axios-cookiejar-support');
const { CookieJar } = require('tough-cookie');
const querystring = require('querystring');

async function run() {
  const cookieJar = new CookieJar();
  const client = wrapper(
    axios.create({
      baseURL: 'https://urja-ops.flockenergy.tech',
      jar: cookieJar,
      withCredentials: true,
      headers: {
        'Origin': 'https://urja-ops.flockenergy.tech',
        'Referer': 'https://urja-ops.flockenergy.tech/',
      }
    })
  );

  try {
    console.log('Logging in to https://urja-ops.flockenergy.tech/login ...');
    const loginRes = await client.post('/login', querystring.stringify({
      email: 'operator@urja.local',
      password: 'urja-ops-2026'
    }), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      }
    });
    console.log('Login Status:', loginRes.status);
    console.log('Login Data:', loginRes.data);
    console.log('Cookies in Jar:', await cookieJar.getCookies('https://urja-ops.flockenergy.tech'));

    console.log('\nFetching /api/meters ...');
    const metersRes = await client.get('/api/meters');
    console.log('Meters Status:', metersRes.status);
    console.log('Meters Content-Type:', metersRes.headers['content-type']);
    console.log('Meters Data (first 1000 chars):', JSON.stringify(metersRes.data).slice(0, 1000));
  } catch (err) {
    console.log('Error:', err.message);
    if (err.response) {
      console.log('Error Response Status:', err.response.status);
      console.log('Error Response Headers:', err.response.headers);
      console.log('Error Response Data:', err.response.data);
    }
  }
}

run();
