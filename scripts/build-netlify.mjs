import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const output = new URL('../dist/client/', import.meta.url);
mkdirSync(output, { recursive: true });

cpSync(new URL('../assets/', import.meta.url), new URL('assets/', output), {
  recursive: true,
});

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of body) {
    crc ^= byte;
    for (let k = 0; k < 8; k++)
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  const result = Buffer.alloc(8 + body.length);
  result.writeUInt32BE(data.length, 0);
  body.copy(result, 4);
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}

for (const size of [192, 512]) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  const colors = [
    [255, 65, 65], [255, 153, 40], [255, 220, 50],
    [45, 205, 100], [50, 150, 255], [175, 85, 240]
  ];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const radius = Math.hypot(x / size - 0.5, y / size - 0.7);
      const band = Math.floor((0.4 - radius) / 0.043);
      const color = y / size <= 0.7 && band >= 0 && band < 6
        ? colors[band] : [15, 35, 70];
      const p = y * (size * 3 + 1) + 1 + x * 3;
      raw.set(color, p);
    }
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;

  writeFileSync(new URL(`icon-${size}.png`, output), Buffer.concat([
    Buffer.from([137,80,78,71,13,10,26,10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]));
}

const manifest = {
  id: '/',
  name: 'Rainbow Sports Billing',
  short_name: 'Rainbow Billing',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#ffffff',
  theme_color: '#16559c',
  icons: [192, 512].map(size => ({
    src: `/icon-${size}.png`,
    sizes: `${size}x${size}`,
    type: 'image/png'
  }))
};

writeFileSync(
  new URL('manifest.json', output),
  JSON.stringify(manifest, null, 2)
);

let html = readFileSync(
  new URL('../index.html', import.meta.url), 'utf8'
);

html = html.replace('</head>', `
<link rel="manifest" href="/manifest.json">
<link rel="apple-touch-icon" href="/icon-192.png">
<meta name="theme-color" content="#16559c">
</head>`);

writeFileSync(new URL('index.html', output), html);

// Public policy pages for Rainbow Sports CRM; no login or customer data required.
const policyPages = {
  "privacy-policy": "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Privacy Policy | Rainbow Sports</title><style>body{margin:0;background:#f4f7fb;color:#172942;font:16px/1.7 system-ui,sans-serif}main{max-width:760px;margin:40px auto;padding:28px;background:white;border-top:6px solid #16559c;box-shadow:0 4px 25px #17294212}h1,h2{line-height:1.3}h2{font-size:1.2rem}a{color:#16559c;overflow-wrap:anywhere}nav{display:flex;flex-wrap:wrap;gap:16px;border-top:1px solid #ddd;padding-top:20px;margin-top:30px}small{color:#48586d}@media(max-width:600px){main{margin:0;padding:20px}}</style></head><body><main><small>RAINBOW SPORTS · CRM &amp; BILLING</small><h1>Privacy Policy</h1><p><small>Effective date: 1 December 2026</small></p><p>Rainbow Sports, Bommidi, Dharmapuri district, Tamil Nadu, India operates Rainbow Sports Billing and the Rainbow Sports CRM WhatsApp integration.</p><h2>Information we handle</h2><p>For orders and billing, we may collect customer names, phone numbers, email addresses, delivery addresses, garment sizes, order details, invoices, payment status and order-related attachments or communications. Staff account information is used to administer the billing application.</p><h2>How we use information</h2><p>We use information to prepare invoices, manage garment orders and production, arrange deliveries, respond to enquiries, maintain business records and send relevant order and service updates. When WhatsApp messaging is enabled, the recipient's number and relevant message content are processed by Meta/WhatsApp to deliver messages and associated status updates.</p><h2>Sharing and retention</h2><p>Information may be processed by hosting and messaging service providers and shared with delivery providers where needed to fulfil orders. Records may be retained to complete transactions, resolve disputes and meet applicable accounting, tax or other legal obligations. We do not offer customer data for sale.</p><h2>Your choices</h2><p>To request access, correction, deletion or to stop optional WhatsApp messages, contact us at <a href=\"mailto:rainbowsports2@gmail.com\">rainbowsports2@gmail.com</a>. See our <a href=\"/data-deletion/\">data deletion instructions</a>. Please do not send passwords, OTPs or payment credentials by email.</p><nav><a href=\"/privacy-policy/\">Privacy Policy</a><a href=\"/data-deletion/\">Data Deletion</a><a href=\"/terms-of-service/\">Terms of Service</a></nav></main></body></html>",
  "data-deletion": "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>User Data Deletion Instructions | Rainbow Sports</title><style>body{margin:0;background:#f4f7fb;color:#172942;font:16px/1.7 system-ui,sans-serif}main{max-width:760px;margin:40px auto;padding:28px;background:white;border-top:6px solid #16559c;box-shadow:0 4px 25px #17294212}h1,h2{line-height:1.3}h2{font-size:1.2rem}a{color:#16559c;overflow-wrap:anywhere}nav{display:flex;flex-wrap:wrap;gap:16px;border-top:1px solid #ddd;padding-top:20px;margin-top:30px}small{color:#48586d}@media(max-width:600px){main{margin:0;padding:20px}}</style></head><body><main><small>RAINBOW SPORTS · CRM &amp; BILLING</small><h1>User Data Deletion Instructions</h1><p><small>Effective date: 1 December 2026</small></p><p>Customers and users of Rainbow Sports Billing or Rainbow Sports CRM may request removal of their personal information from our records.</p><h2>How to request deletion</h2><ol><li>Email <a href=\"mailto:rainbowsports2@gmail.com?subject=Rainbow%20Sports%20Data%20Deletion%20Request\">rainbowsports2@gmail.com</a> with the subject “Rainbow Sports Data Deletion Request”.</li><li>Include the name and phone number or email address associated with your order or account. Include an invoice reference if available, and specify the information you want removed.</li><li>We may ask for reasonable verification of your identity or authority before processing the request.</li></ol><h2>What happens next</h2><p>We will review the request, remove or anonymise eligible personal information, and communicate the outcome. Information required for outstanding transactions, accounting, tax, dispute resolution or other legal obligations may need to be retained for the applicable period. Deletion from our records does not automatically delete messages or data independently retained by WhatsApp or other parties.</p><p>To stop optional WhatsApp updates, you may also contact the same email address. Never include passwords, OTPs or payment credentials.</p><nav><a href=\"/privacy-policy/\">Privacy Policy</a><a href=\"/data-deletion/\">Data Deletion</a><a href=\"/terms-of-service/\">Terms of Service</a></nav></main></body></html>",
  "terms-of-service": "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Terms of Service | Rainbow Sports</title><style>body{margin:0;background:#f4f7fb;color:#172942;font:16px/1.7 system-ui,sans-serif}main{max-width:760px;margin:40px auto;padding:28px;background:white;border-top:6px solid #16559c;box-shadow:0 4px 25px #17294212}h1,h2{line-height:1.3}h2{font-size:1.2rem}a{color:#16559c;overflow-wrap:anywhere}nav{display:flex;flex-wrap:wrap;gap:16px;border-top:1px solid #ddd;padding-top:20px;margin-top:30px}small{color:#48586d}@media(max-width:600px){main{margin:0;padding:20px}}</style></head><body><main><small>RAINBOW SPORTS · CRM &amp; BILLING</small><h1>Terms of Service</h1><p><small>Effective date: 1 December 2026</small></p><p>Rainbow Sports Billing and Rainbow Sports CRM support the garment sales, order management and customer service activities of Rainbow Sports, Bommidi, Tamil Nadu, India.</p><h2>Use of the service</h2><p>Staff access is intended for authorised users. Users must provide accurate information, protect their login details and use the service only for legitimate business activities. Do not attempt unauthorised access or misuse customer information.</p><h2>Orders and payments</h2><p>Product details, quantities, prices, delivery arrangements and payment terms are agreed with Rainbow Sports for the specific order. Please contact us to resolve invoice discrepancies, order changes or payment questions.</p><h2>Communications</h2><p>We may send order confirmations, delivery notices and other service-related messages through WhatsApp or other contact methods. You can contact us to manage optional communications. Third-party services are subject to their own terms.</p><h2>Privacy and contact</h2><p>See our <a href=\"/privacy-policy/\">Privacy Policy</a> and <a href=\"/data-deletion/\">Data Deletion Instructions</a>. For questions, email <a href=\"mailto:rainbowsports2@gmail.com\">rainbowsports2@gmail.com</a>.</p><nav><a href=\"/privacy-policy/\">Privacy Policy</a><a href=\"/data-deletion/\">Data Deletion</a><a href=\"/terms-of-service/\">Terms of Service</a></nav></main></body></html>"
};
for (const [slug, page] of Object.entries(policyPages)) {
  const directory = new URL(slug + '/', output);
  mkdirSync(directory, { recursive: true });
  writeFileSync(new URL('index.html', directory), page, 'utf8');
}

cpSync(new URL('../node_modules/html2canvas/dist/html2canvas.min.js',import.meta.url),new URL('assets/html2canvas.min.js',output));
