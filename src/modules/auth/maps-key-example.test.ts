import fs from 'fs';
import path from 'path';

/** Same pattern as the customer-app Maps key guard — keep example envs placeholder-only. */
const KEY_RE = /AIzaSy[A-Za-z0-9_-]{20,}/;

describe('GOOGLE_MAPS_API_KEY example config (INT-23)', () => {
  it('uses a placeholder in .env.example', () => {
    const example = fs.readFileSync(path.join(__dirname, '../../../.env.example'), 'utf8');
    expect(example).toMatch(/GOOGLE_MAPS_API_KEY=your-google-maps-api-key/);
    expect(example).not.toMatch(KEY_RE);
  });
});
