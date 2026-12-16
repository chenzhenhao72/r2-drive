'use strict';
const http = require('node:http');
const req = http.get('http://127.0.0.1:3000/api/health', (res) => {
  let body = '';
  res.setEncoding('utf8');
  res.on('data', chunk => { body += chunk; if (body.length > 4096) req.destroy(); });
  res.on('end', () => {
    try {
      const value = JSON.parse(body);
      process.exit(res.statusCode === 200 && value.ok === true && value.database === 'ready' ? 0 : 1);
    } catch { process.exit(1); }
  });
});
req.setTimeout(3000, () => req.destroy());
req.on('error', () => process.exit(1));
