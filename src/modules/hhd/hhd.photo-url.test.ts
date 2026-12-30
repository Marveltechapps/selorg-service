import { getFileUrl } from './hhd.photo.controller';

const original = { ...process.env };
afterEach(() => {
  process.env = { ...original };
});

describe('HHD photo URL', () => {
  it('prefers FILE_BASE_URL, then PUBLIC_BASE_URL, before localhost', () => {
    process.env.FILE_BASE_URL = 'https://files.example';
    process.env.PUBLIC_BASE_URL = 'https://api.example';
    expect(getFileUrl('a.jpg')).toBe('https://files.example/uploads/a.jpg');

    delete process.env.FILE_BASE_URL;
    expect(getFileUrl('a.jpg')).toBe('https://api.example/uploads/a.jpg');

    delete process.env.PUBLIC_BASE_URL;
    process.env.PORT = '3334';
    expect(getFileUrl('a.jpg')).toBe('http://localhost:3334/uploads/a.jpg');
  });
});
